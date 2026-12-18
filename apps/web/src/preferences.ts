import { useCallback, useState } from 'react';

/** Choices that only concern this browser: how the page looks, not how Hermione works. */
const DEFAULTS = { theme: 'dark', name: '', panelWidth: '480' };
export type Preference = keyof typeof DEFAULTS;

export function usePreference(key: Preference, fallback: string = DEFAULTS[key]): [string, (value: string) => void] {
  const [value, setValue] = useState(() => localStorage.getItem(`hermione.${key}`) ?? fallback);
  const save = useCallback(
    (next: string) => {
      setValue(next);
      localStorage.setItem(`hermione.${key}`, next);
    },
    [key],
  );
  return [value, save];
}
