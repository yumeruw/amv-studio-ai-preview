import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { readLanguagePreference, resolveLocale, writeLanguagePreference, type LanguagePreference, type Locale } from './localization';
import { interfaceLocalizer } from './interfaceMessages';

const LocaleContext = createContext<{
  locale: Locale;
  preference: LanguagePreference;
  savePreference: (preference: LanguagePreference) => void;
}>({ locale: 'fr', preference: 'system', savePreference: () => {} });

export function LocaleProvider({ children }: { children: ReactNode }) {
  const [preference, setPreference] = useState(() => readLanguagePreference(() => localStorage));
  const [languages, setLanguages] = useState(() => navigator.languages);
  const locale = resolveLocale(preference, languages);
  useEffect(() => {
    const synchronize = () => setLanguages(navigator.languages);
    window.addEventListener('languagechange', synchronize);
    return () => window.removeEventListener('languagechange', synchronize);
  }, []);
  useEffect(() => { document.documentElement.lang = locale; }, [locale]);
  const value = useMemo(() => ({
    locale,
    preference,
    savePreference(next: LanguagePreference) {
      setPreference(next);
      writeLanguagePreference(localStorage, next);
    },
  }), [locale, preference]);
  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>;
}

export const useLocale = () => useContext(LocaleContext);

export function useInterfaceLocalizer() {
  const { locale } = useLocale();
  return useMemo(() => interfaceLocalizer(locale), [locale]);
}

export const useInterfaceText = () => useInterfaceLocalizer().t;
