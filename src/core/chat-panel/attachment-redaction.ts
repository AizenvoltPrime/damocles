// Terminal output, a commit and CI as a composer takes them (docs/invariants.md "Terminal output reaches a prompt only as a framed
// attachment block"): every text the model reads redacted as ForgeJobLog redacts its output, before the chip's preview is made.
import {
  MAX_CI_ATTACHMENT_CHARS,
  MAX_CI_ATTACHMENT_LINES,
  MAX_COMMIT_ATTACHMENT_CHARS,
  MAX_COMMIT_ATTACHMENT_LINES,
  MAX_COMMIT_LABEL_CHARS,
  MAX_TERMINAL_ATTACHMENT_CHARS,
  MAX_TERMINAL_ATTACHMENT_LINES,
  type ChatAttachmentInput,
} from '@shared/types/chat-attachment';
import { cutLabel, headOfShown, tailOfShown } from '@shared/visible-text';
import { redactText } from '../forge/tools/output';

interface Bounds {
  readonly lines: number;
  readonly chars: number;
  readonly keep: 'start' | 'end';
}

const TERMINAL: Bounds = { lines: MAX_TERMINAL_ATTACHMENT_LINES, chars: MAX_TERMINAL_ATTACHMENT_CHARS, keep: 'end' };
const COMMIT: Bounds = { lines: MAX_COMMIT_ATTACHMENT_LINES, chars: MAX_COMMIT_ATTACHMENT_CHARS, keep: 'start' };
const CI: Bounds = { lines: MAX_CI_ATTACHMENT_LINES, chars: MAX_CI_ATTACHMENT_CHARS, keep: 'end' };

// Redaction can lengthen text ("token=x" reads "token=[redacted]"): whole lines go from the end the kind drops only until the
// text is within the kind's own bounds, which the capture applied, so a lengthened text that still fits loses nothing.
function redactedWithin(captured: string, bounds: Bounds): { readonly text: string; readonly dropped: number } {
  const text = redactText(captured);
  if (text.length <= captured.length) return { text, dropped: 0 };
  const lines = text.split('\n');
  let length = text.length;
  let dropped = 0;
  while ((length > bounds.chars || lines.length > bounds.lines) && lines.length > 1) {
    length -= (bounds.keep === 'end' ? lines.shift()! : lines.pop()!).length + 1;
    dropped++;
  }
  const joined = dropped === 0 ? text : lines.join('\n');
  return { text: bounds.keep === 'end' ? tailOfShown(joined, bounds.chars) : headOfShown(joined, bounds.chars), dropped };
}

const optional = <K extends string>(name: K, value: string | undefined): Partial<Record<K, string>> =>
  (value === undefined ? {} : ({ [name]: redactText(value) } as Record<K, string>));

export function redactAttachment(attachment: ChatAttachmentInput): ChatAttachmentInput {
  switch (attachment.kind) {
    case 'terminal': {
      const { text, dropped } = redactedWithin(attachment.text, TERMINAL);
      return {
        ...attachment,
        commandLine: attachment.commandLine === null ? null : redactText(attachment.commandLine),
        terminalTitle: redactText(attachment.terminalTitle),
        text,
        omittedLines: attachment.omittedLines + dropped,
      };
    }
    case 'commit': {
      const { text, dropped } = redactedWithin(attachment.text, COMMIT);
      return {
        ...attachment,
        subject: cutLabel(redactText(attachment.subject), MAX_COMMIT_LABEL_CHARS),
        author: cutLabel(redactText(attachment.author), MAX_COMMIT_LABEL_CHARS),
        text,
        omittedLines: attachment.omittedLines + dropped,
      };
    }
    case 'ci': {
      const { text, dropped } = redactedWithin(attachment.text, CI);
      return {
        ...attachment,
        serverName: redactText(attachment.serverName),
        ...optional('job', attachment.job),
        ...optional('ref', attachment.ref),
        text,
        omittedLines: attachment.omittedLines + dropped,
      };
    }
    default:
      return attachment;
  }
}
