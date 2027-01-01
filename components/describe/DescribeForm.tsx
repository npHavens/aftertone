'use client';
import { useId, useState } from 'react';

// Mirror the Description model in backend/app/main.py: its length limit and DescribedSize.
const maxLength = 300;
export const describedSizes = [15, 25, 50] as const;
type DescribedSize = (typeof describedSizes)[number];

interface DescribeFormProps {
  connected: boolean;
  available: boolean;
  locked: boolean;
  describing: boolean;
  described: boolean;
  error: string;
  onDescribe: (description: string, size: DescribedSize) => void;
  onCancel: () => void;
}

export function DescribeForm({
  connected,
  available,
  locked,
  describing,
  described,
  error,
  onDescribe,
  onCancel,
}: DescribeFormProps) {
  const [description, setDescription] = useState('');
  const [size, setSize] = useState<DescribedSize>(15);
  const fieldId = useId();
  const usable = connected && available && !locked;
  const trimmed = description.trim();

  return (
    <form
      className="describe-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (usable && trimmed && !describing) onDescribe(trimmed, size);
      }}
    >
      <label htmlFor={fieldId}>Describe your playlist</label>
      <textarea
        id={fieldId}
        value={description}
        maxLength={maxLength}
        rows={4}
        disabled={!usable}
        placeholder="Late-90s shoegaze for a night drive, nothing too famous."
        aria-describedby={`${fieldId}-hint`}
        onChange={(event) => setDescription(event.target.value)}
      />
      <small id={`${fieldId}-hint`}>
        {description.length}/{maxLength}
      </small>
      <fieldset className="size-choice" disabled={!usable || describing}>
        <legend>How many songs?</legend>
        {describedSizes.map((choice) => (
          <label key={choice}>
            <input
              type="radio"
              name={`${fieldId}-size`}
              value={choice}
              checked={size === choice}
              onChange={() => setSize(choice)}
            />
            <span>{choice}</span>
          </label>
        ))}
      </fieldset>
      <div className="describe-actions">
        <button className="button" disabled={!usable || describing || !trimmed}>
          {describing ? 'Picking songs…' : described ? 'Suggest new songs' : 'Suggest songs'}{' '}
          <span aria-hidden="true">↗</span>
        </button>
        {describing && (
          <button type="button" className="text-button" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
      {describing && (
        <p className="helper" role="status">
          Gemini is picking songs from your description. Then we check them in your music service,
          in order, until the playlist is full.
        </p>
      )}
      {error && (
        <p className="alert" role="alert">
          {error}
        </p>
      )}
      {!connected && <p className="helper">Connect a music service to describe a playlist.</p>}
      {connected && !available && (
        <p className="helper">
          Describing a playlist needs Gemini, which isn’t configured yet. You can still make a
          playlist from photos.
        </p>
      )}
    </form>
  );
}
