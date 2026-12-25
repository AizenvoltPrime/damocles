import { failureEvidence, failureMessage, failureText, type ConnectFailure } from '../../../shared/connect-failure';
import el from '../../../shared/locales/connect-failure.el.json' with { type: 'json' };
import en from '../../../shared/locales/connect-failure.en.json' with { type: 'json' };
import { visibleText } from '../../../shared/visible-text';

const PREFIX = 'connectFailure.';

function wordsIn(language: string): (key: string, values?: Record<string, unknown>, plural?: number) => string {
  const messages: Readonly<Record<string, string>> = language === 'el' ? el : en;
  return (key, values = {}, plural) => {
    const message = messages[key.slice(PREFIX.length)];
    if (message === undefined) throw new Error(`No text for ${key}`);
    // vue-i18n's plural forms: the singular, ' | ', then the plural; a message with one form uses it for every count
    const [singular, several] = plural === undefined ? [message] : message.split(' | ');
    return (plural === 1 ? singular! : several ?? singular!).replace(/\{(\w+)\}/g, (_match, param: string) => String(values[param] ?? ''));
  };
}

/**
 * A failed attempt in the app's language, in the Connect dialog's words, for a text main shows itself (the `damocles` command's
 * refusal, Show log). A failure's params can be the host's own text, so hidden characters show as escapes, on one line.
 */
export function connectFailureText(failure: ConnectFailure, name: string, language: string): string {
  return visibleText(failureText(failure, name, wordsIn(language), language));
}

/** The failure's code and params as Damocles' log has them, on one line; undefined where its text already tells the reason. */
export function connectFailureDetail(failure: ConnectFailure, name: string, language: string): string | undefined {
  const reason = failure.params['reason'];
  const worded = failureMessage(failure, name).key !== `${PREFIX}${failure.code}`;
  if (reason === undefined || worded || connectFailureText(failure, name, language).includes(visibleText(String(reason)))) return undefined;
  return visibleText(`${failure.code} ${JSON.stringify(failure.params)}`);
}

/** The cause the Connect dialog shows under that text, on one line; undefined for a failure that names none. */
export function connectFailureEvidence(failure: ConnectFailure, language: string): string | undefined {
  const evidence = failureEvidence(failure, wordsIn(language));
  return evidence === undefined ? undefined : visibleText(evidence);
}
