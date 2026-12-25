import { h, type FunctionalComponent } from 'vue';
import { isolatedParts } from '@shared/bidi-isolate';

/**
 * A sentence whose paths were marked with isolated(): each reads left to right in the mono face, a little smaller than the
 * words around it. A render function, since a template would put its own white space between the runs.
 */
export const PathText: FunctionalComponent<{ readonly text: string }> = (props) =>
  isolatedParts(props.text).map((part) => (part.isolated ? h('span', { dir: 'ltr', class: 'font-mono text-[0.92em]' }, part.text) : part.text));
PathText.props = { text: { type: String, required: true } };
