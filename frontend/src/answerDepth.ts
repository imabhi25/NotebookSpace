import type { SubjectSettings } from './types';

export type AnswerDepth = SubjectSettings['response_length'];
export const depths: Array<{ value: AnswerDepth; label: string }> = [
  { value: 'concise', label: 'Concise' },
  { value: 'default', label: 'Balanced' },
  { value: 'detailed', label: 'Detailed' },
];

export const depthOption = (value: AnswerDepth) => depths.find((d) => d.value === value) ?? depths[1];

export const settingsForDepth = (value: AnswerDepth): SubjectSettings => ({
  response_length: value,
  response_style: value === 'detailed' ? 'learning-guide' : 'general',
});
