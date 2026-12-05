import { useId } from "react";

interface Props<T extends string | number> {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
  disabled: boolean;
}

export function TeachingChoices<T extends string | number>({ label, value, options, onChange, disabled }: Props<T>) {
  const name = useId();
  return <fieldset className="teaching-choice" disabled={disabled}>
    <legend>{label}</legend>
    <div className="teaching-choice__segments">
      {options.map(option => <label key={option.value} className="teaching-choice__segment">
        <input type="radio" name={name} value={option.value} checked={value === option.value} onChange={() => onChange(option.value)} />
        {option.label}
      </label>)}
    </div>
  </fieldset>;
}
