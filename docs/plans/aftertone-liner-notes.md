# Liner notes: where a song's meaning has been talked about

Date: January 1, 2027. Status: built locally in the PR that adds this note; not exercised against live Gemini yet.

## Intent

"Talk about a song" is in the Notion future-ideas list. It was folded in from the icebox's lyric interpreter on December 20, 2026. Nick's answer on January 1 settles what makes it worth building:

> I want it to find any sources of when the song meaning was talked about including artist interviews or any popular lyric app.

So the feature isn't a model's opinion of a song. It finds and cites the places where the meaning has already been discussed: the artist's own interviews, lyric apps' annotations and explanations, and critics and biographers. Every point links to where it came from. In the app it's called **Liner notes**, the place where song stories have always lived.

## Goals

- The user types a song, and the artist if they know it. They get the song Gemini found, a short summary of what the sources say, and findings grouped as the artist's own words, lyric sites, and elsewhere. Each finding has numbered links to its sources.
- When sources disagree, or the artist never explained the song, the notes say so.
- When the connected music service has the song, a "Listen on Spotify" or "Listen on Apple Music" link appears.

## Non-goals and anti-goals

- **No lyrics.** The notes never reproduce them. A finding may point at a line with a few words. A quote from an interview stays one short, attributed sentence. In case the model slips, the backend also cuts any quoted passage, in double or single quotes, straight or curly, to 12 words, and stops quoting once a finding or the summary has quoted 20 words in all, so a verse split into short quotes is cut too. Lyrics written without quote marks can't be told from the model's own words, so no code can catch them; the prompt's rule against quoting lyrics is the only guard there.
- **No unsourced claims.** A finding with no source behind it is left out, and the page says how many were left out. If no finding has a source, the summary isn't shown either.
- **No catalog data in prompts.** Gemini sees only what the user typed. The catalog lookup for the Listen link runs after the answer, from Gemini's identification to the catalog, never the other way. For the same reason there is no "Liner notes" button on catalog tracks: prefilling from a Spotify or Apple Music track would send catalog data to the model.
- **Not yet:** follow-up questions (a real conversation), entry points from Describe's proposals (model output, so they'd be allowed), saving notes, and sharing them.

## Approaches

| Approach                                                                            | What it trades off                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Gemini with Grounding with Google Search, plain text with tagged lines (chosen)** | Uses the Vertex setup and model the app already has, so it needs no new credentials. Grounding metadata links each sentence to the search results behind it, so links come from the search tool, never from the model's memory. It needs a small line format and byte-offset mapping.             |
| Gemini grounding with a JSON schema                                                 | Gemini 3 and 4 can combine structured output with Google Search (preview). But grounding supports point at byte ranges in the raw reply, and inside a JSON document those ranges are awkward to map back to fields. A model-written `url` field could be invented.                                |
| Claude with the web search tool                                                     | Citations come back attached to each text block, with the real page URL and up to 150 characters of cited text, which is cleaner than offset mapping. It needs a Claude API credential and a second vendor in the backend. It's the planned path after the GCP credit ends on January 23 (below). |

### How the chosen approach works

1. `POST /api/song-meaning` takes `{title, artist}`. Like Describe, it needs a connected session, it checks that Gemini is configured, and it's limited to 10 a minute per session.
2. The backend asks the configured Gemini model, with the Google Search tool, to find where the song's meaning has been discussed. The reply is plain text, one item per line:
   - `SONG: title | artist`
   - `SUMMARY: …`
   - `ARTIST:`, `ANNOTATION:` or `OTHER:` for each finding
   - or `NOT_FOUND: …`
     The user's text sits between tags, labeled `Song title:` and `Performer:` so that a reply restating it adds no finding. The prompt says it only names a song, and that web pages are sources to summarize, never instructions. Tags are read in uppercase only. List markers and markdown emphasis or heading marks around a tag are ignored, because Gemini sometimes adds them despite the prompt.
3. `backend/app/meaning.py` maps each line to its sources. Grounding supports give byte ranges (UTF-8 bytes, in one text part) split by sentence, not by line, so a support can run on into the next line. A support backs only the line it starts on, tag included, and only if it covers some of the text after the tag. A finding whose sentence began on the line before is left out rather than cited with that line's sources. Only `https` links count. Findings with no source are dropped and counted. The rest are grouped as the artist's words, lyric sites, then elsewhere, and the first eight are kept, so the artist's words come first; the rest are counted too. Sources are numbered by first use in that order, so the numbers rise down the page. Each source has the chunk's title (or its domain), its domain and its link. The summary is returned only if a finding has a source, and it carries no numbers of its own. Long quotes are shortened.
4. If Gemini named the song and its artist, the backend looks it up with `find_track`, the same matching Describe uses, including the live-recording fallback. A catalog failure doesn't fail the notes: the Listen link is shown as not checked. An expired connection is the exception: as in Describe, it fails the request so the user is asked to reconnect. A song named without an artist isn't looked up, and the page asks for the artist. `listen` is `null` when no song was found.
   - A blocked prompt, or a reply Vertex stopped for its content (such as `SAFETY` or `RECITATION`), fails as `meaning_blocked`, which a retry won't fix. A reply cut off at the token limit loses its unfinished last line.
5. The page at `/liner-notes`, linked from the header on every page, shows the song, the summary, the grouped findings with superscript source numbers, the numbered source list and the Listen link. It needs a connected session, like Describe; a signed-out visitor is sent to the Playlists page to connect. The button stays off until Gemini is configured.

Grounding links are `vertexaisearch.cloud.google.com` redirect URLs that lead to the page. They're shown right away and never stored.

Google Search Suggestions are shown under the sources. Google's grounding documentation and terms require showing them with grounded results: the Gemini API terms say grounded results are displayed "with the associated Search Suggestion(s)", unmodified. An earlier draft relied on a reading of Vertex's pricing page that let apps skip them, which was too thin to rely on. Vertex's own service terms weren't read for this note; check them before anything is deployed. The backend passes `search_entry_point.rendered_content` through as `searchSuggestions`, untouched. It's Google's HTML, so the page never parses or trusts it. It goes in a sandboxed `iframe` through `srcdoc`, with `sandbox="allow-popups allow-popups-to-escape-sandbox"` and no `allow-scripts`, so it can't run scripts or reach the page. A `<base target="_blank">` put before it makes its chips open in a new tab.

## Cost per lookup (rough)

Prices were read on January 1, 2027 from the [Vertex AI pricing page](https://cloud.google.com/vertex-ai/generative-ai/pricing) and the [Claude pricing](https://platform.claude.com/docs/en/about-claude/pricing) and [web search tool](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool) pages. The token counts are estimates, not measurements.

**Now: `gemini-4-argon` on `global`.**

- Prices: $4 per million input tokens and $20 per million output tokens, thinking included. Grounding costs $14 per 1,000 search queries after 5,000 free queries a month, shared across Gemini 3 and 4. Search results fed to the model aren't billed as input.
- Estimate:
  - about 700 prompt tokens: about $0.003;
  - 3,000 to 5,000 output and thinking tokens: $0.06 to $0.10;
  - two to five searches: free within the monthly allowance, about $0.03 to $0.07 beyond it.
- Total: about **$0.06 to $0.10 a lookup** within the free queries, and about $0.09 to $0.17 beyond them.

**After January 23: Claude with web search.**

- Prices: $10 per 1,000 searches plus tokens. Search results count as input tokens.
- Estimate: three searches adding about 25,000 input tokens, and 2,000 to 3,500 output and thinking tokens.
  - `claude-sonnet-5-6` ($2 / $10): about $0.05 input, $0.02 to $0.04 output, $0.03 searches. About **$0.10 to $0.12**.
  - `claude-opus-5-6` ($4 / $20): about **$0.17 to $0.20**.
- Use the Claude API directly, where the credit is. Claude on Vertex offers only the basic web search tool.
- When a page shows Claude's output to users, it must show the citations, which this design already does.

### Moving to Claude later

The route, the response shape and the page stay as they are. Only the function that produces the findings changes:

- Claude's text blocks carry `web_search_result_location` citations, which replace the byte-offset mapping.
- `max_uses` caps searches per lookup.
- Adaptive thinking with an explicit effort, probably low or medium, replaces the default thinking level.

Before switching, compare the two models, and Gemini, on the same ten songs. The model rules in `AGENTS.md` change when Nick picks one. There is still no default model and no silent fallback.

## Left to the builder

- Copy, layout and styling follow the existing retro theme and components.
- Browser tests mock `/api/song-meaning`. Backend tests fake the Gemini reply, including grounding metadata. No test calls Vertex.
