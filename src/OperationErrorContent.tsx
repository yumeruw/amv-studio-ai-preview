import { useLocale, useInterfaceText } from './LocaleProvider';
import { presentOperationError } from './operationErrorPresentation';

export default function OperationErrorContent({ error, fallback }: { error: string; fallback: string }) {
  const { locale } = useLocale();
  const t = useInterfaceText();
  const { summary, details } = presentOperationError(error, fallback, locale);
  return <>
    <span>{summary}</span>
    {details && <details className="operation-error-details"><summary>{t('technicalDetails')}</summary><pre>{details}</pre></details>}
  </>;
}
