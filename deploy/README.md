# Deploying Aftertone to Cloud Run

Nick runs every command here that creates or changes something, and types every secret value himself. Agents may run read-only `gcloud` list and describe commands. Nothing in this file has been run yet: the images and the app's side were tested locally, and the cloud steps come from Google's documentation.

## What gets deployed

| Service             | Runs                 | Who can call it                                 | Runs as             |
| ------------------- | -------------------- | ----------------------------------------------- | ------------------- |
| `aftertone-gateway` | `Dockerfile`         | People on the allowlist, after a Google sign-in | `aftertone-gateway` |
| `aftertone-backend` | `backend/Dockerfile` | Only the gateway's service account              | `aftertone-backend` |

The browser talks only to the gateway. Identity-Aware Proxy (IAP) checks the Google sign-in before a request reaches it. The gateway forwards `/api` to the backend with an identity token from Google's metadata server, and Cloud Run rejects any other call to the backend. `lib/server/local-api-proxy.ts` uses such a backend only on Cloud Run, and only the one named in `AFTERTONE_BACKEND_ORIGIN`.

Sessions and publish records are SQLite in the backend instance's memory. That decides two settings:

- **At most one backend instance.** A second one wouldn't know the first one's sessions or publish records.
- **No minimum instance.** Cloud Run stops an idle instance, usually within 15 minutes, and a deploy replaces it. Either one signs everyone out of their music service and forgets publish records. If that happens during a publish, check the music library before publishing again. Moving the store to Firestore is the later fix.

## Phase 0: see what it costs

Cloud Billing can export every charge to BigQuery, where a query shows cost by project and service. Do this before the first deploy.

**Where should it live?** Recommended: a small project of its own, here called `nhs-ops`. Google recommends a separate project too. Billing data covers the whole billing account, so keeping it in `nhs-aftertone` would show it to anyone given access to this app's project, and would tie it to this app's lifetime. Nick decides this before running anything.

1. Create the project and dataset. The project ID must be unused anywhere in Google Cloud, so it may need a suffix.

   ```sh
   export OPS_PROJECT=nhs-ops
   gcloud projects create $OPS_PROJECT --organization=YOUR_ORGANIZATION_ID
   gcloud billing projects link $OPS_PROJECT --billing-account=YOUR_BILLING_ACCOUNT_ID
   gcloud services enable bigquery.googleapis.com --project=$OPS_PROJECT
   bq --location=US mk --dataset ${OPS_PROJECT}:billing_export
   ```

2. In the console, open **Billing → Billing export → BigQuery export**. Enable **Standard usage cost** with that project and dataset. The detailed export adds cost per resource and can wait.
3. Leave `billing-export-bigquery@system.gserviceaccount.com` in the dataset's permissions. It writes the data.

Use the `US` multi-region, which can't be changed later. A multi-region dataset also receives the current and previous month, within about five days; a regional one starts empty. Turned on by 2027-01-31, it will include December 2026. At this size, storage and queries should stay within BigQuery's free tier.

## 1. Set up the project

Run everything from the repository root, on an up-to-date `main`, in one terminal, because later steps reuse these variables.

```sh
export PROJECT=nhs-aftertone
export REGION=us-central1
export REGISTRY=$REGION-docker.pkg.dev/$PROJECT/aftertone
export PROJECT_NUMBER=$(gcloud projects describe $PROJECT --format='value(projectNumber)')
export GATEWAY_SA=aftertone-gateway@$PROJECT.iam.gserviceaccount.com
export BACKEND_SA=aftertone-backend@$PROJECT.iam.gserviceaccount.com

gcloud services enable --project=$PROJECT \
  run.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com \
  iap.googleapis.com iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com
```

`us-central1` has Cloud Run's lowest prices and supports domain mappings.

## 2. Build and push the images

```sh
gcloud artifacts repositories create aftertone --project=$PROJECT --location=$REGION \
  --repository-format=docker --description="Aftertone images"
gcloud auth configure-docker $REGION-docker.pkg.dev

export TAG=$(git rev-parse HEAD)
git archive HEAD | docker buildx build --platform linux/amd64 --load --tag $REGISTRY/gateway:$TAG -
git archive HEAD:backend | docker buildx build --platform linux/amd64 --load --tag $REGISTRY/backend:$TAG -
docker push $REGISTRY/gateway:$TAG
docker push $REGISTRY/backend:$TAG
```

Cloud Run needs `linux/amd64`, which an Apple silicon Mac doesn't build by default. `git archive` sends only committed files, so each image matches the commit in its tag, and `.env` files, keys and local data stay out.

## 3. Create the service accounts

```sh
gcloud iam service-accounts create aftertone-gateway --project=$PROJECT
gcloud iam service-accounts create aftertone-backend --project=$PROJECT

gcloud iam roles create aftertoneVertexCaller --project=$PROJECT \
  --title="Aftertone Vertex caller" --permissions=aiplatform.endpoints.predict
gcloud projects add-iam-policy-binding $PROJECT --condition=None \
  --member=serviceAccount:$BACKEND_SA --role=projects/$PROJECT/roles/aftertoneVertexCaller
```

The backend can only send prompts to Vertex models, and it does that as its service account, so there's no Gemini API key. The gateway gets no project role. If recognition fails and the log shows Vertex's 403 `PERMISSION_DENIED`, grant `$BACKEND_SA` the broader `roles/aiplatform.user` instead.

## 4. Enter the secrets

| Secret                        | Value                                   | How the backend gets it |
| ----------------------------- | --------------------------------------- | ----------------------- |
| `aftertone-session-key`       | A new Fernet key that encrypts sessions | `TOKEN_ENCRYPTION_KEY`  |
| `aftertone-spotify-client-id` | The Spotify app's Client ID             | `SPOTIFY_CLIENT_ID`     |
| `aftertone-apple-music-key`   | The MusicKit `.p8` file                 | A file, read at startup |

```sh
for SECRET in aftertone-session-key aftertone-spotify-client-id aftertone-apple-music-key; do
  gcloud secrets create $SECRET --project=$PROJECT --replication-policy=automatic
  gcloud secrets add-iam-policy-binding $SECRET --project=$PROJECT \
    --member=serviceAccount:$BACKEND_SA --role=roles/secretmanager.secretAccessor
done
```

Then add the values. None of these commands shows a value or leaves it in the shell history.

Generate the session key and send it straight to Secret Manager, without reusing the local one:

```sh
uv run --project backend python -c \
  'import sys; from cryptography.fernet import Fernet; sys.stdout.write(Fernet.generate_key().decode())' |
  gcloud secrets versions add aftertone-session-key --project=$PROJECT --data-file=-
```

Run this line, paste the Spotify Client ID and press Return. Nothing appears while you paste:

```sh
read -rs VALUE && printf %s "$VALUE" | gcloud secrets versions add aftertone-spotify-client-id --project=$PROJECT --data-file=-; unset VALUE
```

Give the path of the downloaded MusicKit key:

```sh
gcloud secrets versions add aftertone-apple-music-key --project=$PROJECT --data-file=/path/to/AuthKey.p8
```

After changing a secret later, deploy the backend again, because a running instance keeps the old value.

## 5. Create the backend

Start with the gateway's `run.app` address, so the app can be tested before any DNS change. Step 8 switches to the domain. The Apple Team ID and Key ID come from the Apple Developer account. They only name the key, so they're plain settings.

```sh
export APP_ORIGIN=https://aftertone-gateway-$PROJECT_NUMBER.$REGION.run.app
export APPLE_TEAM_ID=YOUR_TEAM_ID
export APPLE_KEY_ID=YOUR_KEY_ID

SETTINGS=FRONTEND_ORIGIN=$APP_ORIGIN
SETTINGS+=,SPOTIFY_REDIRECT_URI=$APP_ORIGIN/api/auth/spotify/callback
SETTINGS+=,GOOGLE_CLOUD_PROJECT=$PROJECT,GOOGLE_CLOUD_LOCATION=global
SETTINGS+=,GEMINI_MODEL=gemini-4-argon,VERTEX_ACCESS_VERIFIED=true
SETTINGS+=,APPLE_TEAM_ID=$APPLE_TEAM_ID,APPLE_KEY_ID=$APPLE_KEY_ID
SETTINGS+=,APPLE_PRIVATE_KEY_PATH=/secrets/apple-music-key.p8

SECRETS=TOKEN_ENCRYPTION_KEY=aftertone-session-key:latest
SECRETS+=,SPOTIFY_CLIENT_ID=aftertone-spotify-client-id:latest
SECRETS+=,/secrets/apple-music-key.p8=aftertone-apple-music-key:latest

gcloud run deploy aftertone-backend --project=$PROJECT --region=$REGION \
  --image=$REGISTRY/backend:$TAG --service-account=$BACKEND_SA \
  --no-allow-unauthenticated --min-instances=0 --max-instances=1 \
  --cpu=1 --memory=1Gi --timeout=150 --cpu-boost \
  --set-env-vars=$SETTINGS --set-secrets=$SECRETS
```

Let the gateway call it:

```sh
gcloud run services add-iam-policy-binding aftertone-backend --project=$PROJECT --region=$REGION \
  --member=serviceAccount:$GATEWAY_SA --role=roles/run.invoker
```

## 6. Create the gateway behind IAP

```sh
export BACKEND_ORIGIN=$(gcloud run services describe aftertone-backend \
  --project=$PROJECT --region=$REGION --format='value(status.url)')

gcloud run deploy aftertone-gateway --project=$PROJECT --region=$REGION \
  --image=$REGISTRY/gateway:$TAG --service-account=$GATEWAY_SA \
  --no-allow-unauthenticated --iap --min-instances=0 --max-instances=1 \
  --cpu=1 --memory=512Mi --timeout=150 --cpu-boost \
  --set-env-vars=AFTERTONE_BACKEND_ORIGIN=$BACKEND_ORIGIN

gcloud run services add-iam-policy-binding aftertone-gateway --project=$PROJECT --region=$REGION \
  --member=serviceAccount:service-$PROJECT_NUMBER@gcp-sa-iap.iam.gserviceaccount.com \
  --role=roles/run.invoker
```

The last command lets IAP pass signed-in requests on. If the first `--iap` deploy reports `Setting IAM permissions failed`, run the deploy once more.

### The allowlist

The `nohandstack.com` organization allows roles only for its own accounts (`iam.allowedPolicyMemberDomains`), so a Gmail address can't be added to IAP directly. Google checks a group's domain but not its members' domains, so a group does the job without loosening that policy, and the addresses never appear in this public repository.

1. In [Google Groups](https://groups.google.com), create `aftertone-users@nohandstack.com`. Turn on members from outside the organization, and let only owners add members or change settings. If external members aren't offered, allow them first in the Admin console's Groups for Business sharing settings.
2. Add each allowed Google account as a member, your own included.
3. Give the group access:

   ```sh
   gcloud iap web add-iam-policy-binding --project=$PROJECT --region=$REGION \
     --resource-type=cloud-run --service=aftertone-gateway \
     --member=group:aftertone-users@nohandstack.com --role=roles/iap.httpsResourceAccessor
   ```

A new group can take up to 24 hours to be accepted there. To test sooner, run the same command with `--member=user:` and your own `nohandstack.com` account.

### Sign-in for accounts outside the organization

Google's default IAP sign-in accepts only the organization's own accounts. For anyone else, in the console for `nhs-aftertone`:

1. Under [Google Auth Platform → Branding](https://console.cloud.google.com/auth/branding), name the app, then set the audience to **External** and publish it to production. IAP asks only for the person's identity. Google may show the domain instead of the app's name until it has verified the branding.
2. Under [Security → Identity-Aware Proxy](https://console.cloud.google.com/security/iap), open the settings of `aftertone-gateway`, choose a custom OAuth client and use **Auto generate credentials**. The client secret stays inside Google Cloud.

Being able to sign in isn't access: only the group's members get past IAP.

## 7. Set up the music services and test

- **Spotify:** in the [developer dashboard](https://developer.spotify.com/dashboard), add `$APP_ORIGIN/api/auth/spotify/callback` as a redirect URI, spelled exactly as `echo $APP_ORIGIN/api/auth/spotify/callback` prints it. Keep the `127.0.0.1` one for local work. Under User Management, add the name and Spotify email of everyone who will connect Spotify. Development mode allows five people, and they all share the app's request quota.
- **Apple Music:** nothing to register. The backend signs the browser's token for the origin in `FRONTEND_ORIGIN`, so a wrong origin shows up as a failed Apple sign-in. Any Apple Music subscriber on the allowlist can connect.

Check the access rules before sharing the address:

```sh
curl -s -o /dev/null -w '%{http_code}\n' $BACKEND_ORIGIN/api/session
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' $APP_ORIGIN/
```

The backend must answer `403`, and the gateway must redirect to `accounts.google.com`.

### Check who gets in

Use a new private window for each account, and go in this order, so a failure points at one cause:

1. **Your `nohandstack.com` account:** it must reach the app. If it's refused, check the group's IAP access, or wait if the group is new.
2. **A Gmail account in the group:** it must reach the app too. If only this one fails, check the group's outside-member setting, the **External** audience and the custom OAuth client.
3. **A Gmail account that isn't in the group:** it can sign in to Google, but must get Google's refusal page (a `403`) and never see Aftertone. If it gets in, shut everyone out (see [Undo and stop](#undo-and-stop)) before looking for the cause.
4. **The Gmail account from check 2, after you remove it from the group:** keep reloading until it's refused, so you know how long removing someone takes. Then add it back.

If you gave your own account access with `--member=user:`, remove that before check 1, or the check won't test the group. To see which account a browser is using, add `/?gcp-iap-mode=IDENTITY` to the app's address. To sign in again, add `/?gcp-iap-mode=CLEAR_LOGIN_COOKIE`.

Then, with the allowlisted Gmail account on a phone: scan an album photo, describe a playlist, and publish one playlist each on Spotify and Apple Music.

If Liner notes is deployed, look up one song there too. It uses Gemini with Google Search, and Google's docs don't say whether the backend's narrow Vertex role covers that. If it fails and the log shows Vertex's `403`, grant the broader role named in step 3.

When something fails, the logs never contain tokens:

```sh
gcloud run services logs read aftertone-backend --project=$PROJECT --region=$REGION --limit=50
```

If the page stops responding after sitting open for a long time, reload it: the Google sign-in has expired, and only a page load can renew it.

## 8. Move to aftertone.nohandstack.com

```sh
gcloud components install beta
gcloud domains verify nohandstack.com
gcloud beta run domain-mappings create --project=$PROJECT --region=$REGION \
  --service=aftertone-gateway --domain=aftertone.nohandstack.com
gcloud beta run domain-mappings describe --project=$PROJECT --region=$REGION \
  --domain=aftertone.nohandstack.com
```

Run them one at a time. `verify` opens Search Console, which gives a TXT record to add. `describe` lists the record for `aftertone`, normally a CNAME. Both go in Squarespace, which hosts the domain's DNS. The certificate usually takes 15 minutes and can take 24 hours.

**Check that the domain asks for a Google sign-in before doing anything else.** Google says IAP covers every way into a service but doesn't mention domain mappings, which are a preview feature:

```sh
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' https://aftertone.nohandstack.com/
```

If it answers `200`, delete the mapping at once with `gcloud beta run domain-mappings delete` and the same flags. Then either keep the `run.app` address, which works the same, or put IAP on a load balancer in front, for about $18 a month more.

Otherwise, add `https://aftertone.nohandstack.com/api/auth/spotify/callback` in the Spotify dashboard and switch the app over:

```sh
export APP_ORIGIN=https://aftertone.nohandstack.com
gcloud run services update aftertone-backend --project=$PROJECT --region=$REGION \
  --update-env-vars=FRONTEND_ORIGIN=$APP_ORIGIN,SPOTIFY_REDIRECT_URI=$APP_ORIGIN/api/auth/spotify/callback
```

From then on the `run.app` address still loads, but the backend rejects everything it submits, because it accepts one origin.

## Deploys from GitHub

[`deploy.yml`](../.github/workflows/deploy.yml) builds `main`, tests the images, pushes them and updates both services. It starts only by hand (**Actions → Deploy → Run workflow**) and stops with an explanation until this section is done. Each run also asks you to confirm that nobody is creating a playlist, because it replaces the backend. It uses Workload Identity Federation: GitHub proves which workflow is running, and Google returns short-lived access, so there's no key to store or leak. [`deploy-images.yml`](../.github/workflows/deploy-images.yml) is separate. It builds and tests the images on pull requests that change them, with no cloud access.

```sh
export DEPLOY_SA=aftertone-deployer@$PROJECT.iam.gserviceaccount.com
gcloud iam service-accounts create aftertone-deployer --project=$PROJECT

gcloud artifacts repositories add-iam-policy-binding aftertone --project=$PROJECT \
  --location=$REGION --member=serviceAccount:$DEPLOY_SA --role=roles/artifactregistry.writer
for SERVICE in aftertone-gateway aftertone-backend; do
  gcloud run services add-iam-policy-binding $SERVICE --project=$PROJECT --region=$REGION \
    --member=serviceAccount:$DEPLOY_SA --role=roles/run.developer
  gcloud iam service-accounts add-iam-policy-binding $SERVICE@$PROJECT.iam.gserviceaccount.com \
    --project=$PROJECT --member=serviceAccount:$DEPLOY_SA --role=roles/iam.serviceAccountUser
done
```

The deployer can replace those two services' images and nothing else: it can't change who may call them or read a secret directly. Code it deploys does run with the backend's access, so the next step accepts only this workflow file on `main`:

```sh
gcloud iam workload-identity-pools create github --project=$PROJECT --location=global
gcloud iam workload-identity-pools providers create-oidc aftertone --project=$PROJECT \
  --location=global --workload-identity-pool=github \
  --issuer-uri=https://token.actions.githubusercontent.com \
  --attribute-mapping=google.subject=assertion.sub,attribute.repository_id=assertion.repository_id \
  --attribute-condition="assertion.repository_id == '1250694976' && assertion.workflow_ref == 'npHavens/aftertone/.github/workflows/deploy.yml@refs/heads/main' && assertion.event_name == 'workflow_dispatch'"

gcloud iam service-accounts add-iam-policy-binding $DEPLOY_SA --project=$PROJECT \
  --role=roles/iam.workloadIdentityUser \
  --member="principalSet://iam.googleapis.com/projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/github/attribute.repository_id/1250694976"

gh variable set GCP_DEPLOY_SERVICE_ACCOUNT --repo npHavens/aftertone --body $DEPLOY_SA
gh variable set GCP_WORKLOAD_IDENTITY_PROVIDER --repo npHavens/aftertone \
  --body projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/github/providers/aftertone
```

Neither variable is secret. Wait about five minutes before the first run. `1250694976` is this repository's ID, which stays the same if the repository is renamed and can't be taken over by someone reusing the name.

## Undo and stop

- **Roll back a service:** `gcloud run revisions list --service=aftertone-gateway`, then `gcloud run services update-traffic aftertone-gateway --to-revisions=REVISION=100`, both with `--project` and `--region`. After that, a manual deploy gets no traffic until you run `update-traffic` with `--to-latest`. The Deploy workflow does that itself.
- **Remove a person:** remove them from the group, and from the Spotify dashboard's User Management if they're listed there. IAP checks access on every request, but Google says a group removal usually takes several minutes and can take hours.
- **Shut everyone out:** remove the group's IAP access with `gcloud iap web remove-iam-policy-binding` and the flags that added it. This usually takes a few minutes, so it's also the faster way to cut off one person. Remove them from the group too, and wait a few hours before giving the group access again, or they may get back in.
- **Take it down:** `gcloud run services delete` for both services. The secrets and images stay.

## What it costs

Estimated from Google's `us-central1` list prices on 2027-01-01, for a handful of people:

| Item                | Price                                                                           | Expected a month |
| ------------------- | ------------------------------------------------------------------------------- | ---------------- |
| Cloud Run           | $0.000024 per vCPU-second and $0.0000025 per GiB-second while handling requests | $0               |
| Artifact Registry   | About $0.10 per GiB after the first 0.5 GiB; one pair of images is about 0.3 GB | Under $0.50      |
| Secret Manager      | $0.06 per active version after the first 6; this uses 3                         | $0               |
| IAP, domain mapping | No charge listed for either; a load balancer, if step 8 needs one, is about $18 | $0               |
| Gemini on Vertex    | Per token, the same as running locally                                          | Depends on use   |

Cloud Run's free 180,000 vCPU-seconds a month cover about 25 hours of requests, because a request keeps both services busy. The free amounts are shared by every project on the billing account. Old images add up slowly: delete them now and then with `gcloud artifacts docker images delete`.

**If Liner notes is deployed**, its Google searches cost extra. Google includes 5,000 search queries a month, shared by all Gemini 3 and 4 models, then charges $14 per 1,000, and one question can use several queries. Only a daily limit in the app would cap that, and it doesn't have one yet: it limits each session to 10 questions a minute. A budget alert only sends a warning.
