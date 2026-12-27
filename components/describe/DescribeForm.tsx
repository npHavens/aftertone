'use client';
import { useId, useState } from 'react';

// Mirrors the Description model's limit in backend/app/main.py.
const maxLength = 300;

interface DescribeFormProps {
  connected: boolean;
  available: boolean;
  locked: boolean;
  describing: boolean;
  described: boolean;
  error: string;
  onDescribe: (description: string) => void;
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
  const fieldId = useId();
  const usable = connected && available && !locked;
  const trimmed = description.trim();

  return (
    <form
      className="describe-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (usable && trimmed && !describing) onDescribe(trimmed);
      }}
    >
      <label htmlFor={fieldId}>Describe your playlist</label>
      <textarea
        id={fieldId}
        value={description}
        maxLength={maxLength}
        rows={4}
        disabled={!usable}
        placeholder="Songs for a rainy Sunday morning, coffee on, nowhere to be."
        aria-describedby={`${fieldId}-hint`}
        onChange={(event) => setDescription(event.target.value)}
      />
      <small id={`${fieldId}-hint`}>
        A mood, a moment or a story. You’ll get up to 15 songs to review. {description.length}/
        {maxLength}
      </small>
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
          Gemini is picking songs from your description. Then we find each one in your music
          service.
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
