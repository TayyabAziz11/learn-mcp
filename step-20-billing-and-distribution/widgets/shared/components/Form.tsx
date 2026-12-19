// A small form: labelled fields plus one submit button. The order form uses
// it for quantities; any future form widget gets the same look for free.
import type { ReactNode } from "react";

export interface FieldProps {
  label: ReactNode;
  children: ReactNode;
}

export function Field({ label, children }: FieldProps) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
    </label>
  );
}

export interface FormProps {
  children: ReactNode;
  submitLabel: string;
  submittingLabel?: string;
  submitting?: boolean;
  disabled?: boolean;
  onSubmit: () => void;
}

export function Form({ children, submitLabel, submittingLabel, submitting = false, disabled = false, onSubmit }: FormProps) {
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!submitting && !disabled) onSubmit();
      }}
    >
      {children}
      <div>
        <button type="submit" className="btn btn-primary" disabled={submitting || disabled}>
          {submitting ? (submittingLabel ?? submitLabel) : submitLabel}
        </button>
      </div>
    </form>
  );
}
