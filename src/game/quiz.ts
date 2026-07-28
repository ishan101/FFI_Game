/**
 * QUIZ CONTENT
 * ============
 * Four checkpoints, four candidate answers each, one correct. The subject is
 * India's independence, and the content is authored under three rules:
 *
 *  1. Historically accurate, and *uncontested*. Anything with a genuine
 *     scholarly dispute (for instance which day Nehru raised the flag over the
 *     Red Fort — 15 or 16 August 1947) is avoided rather than asserted.
 *  2. Wrong answers are plausible, never silly. They are real dates, real
 *     people and real movements, so the question tests knowledge instead of
 *     rewarding pattern-matching on the one sensible-looking option.
 *  3. Every question carries a short factual explanation, shown after the
 *     answer, which also says why the tempting wrong answer is wrong. Dying
 *     should teach something.
 *
 * `answers` is the AUTHORED order and `correctIndex` indexes into it. The
 * director shuffles slots per attempt (seeded, reproducible) and the
 * `quiz:answered` event always reports the authored index, which is what the
 * HUD expects.
 */

import type { QuizQuestion } from '../core/types';

export const QUIZ: QuizQuestion[] = [
  {
    question: 'On which date did India become independent?',
    answers: ['15 August 1947', '26 January 1950', '2 October 1947', '26 January 1930'],
    correctIndex: 0,
    explanation:
      'India became independent at midnight on 15 August 1947. 26 January 1950 is Republic Day, the day the Constitution came into force.',
  },
  {
    question: 'Who became independent India\u2019s first Prime Minister?',
    answers: [
      'Jawaharlal Nehru',
      'Sardar Vallabhbhai Patel',
      'Dr. Rajendra Prasad',
      'C. Rajagopalachari',
    ],
    correctIndex: 0,
    explanation:
      'Jawaharlal Nehru was sworn in as Prime Minister and gave the \u201cTryst with Destiny\u201d speech. Patel was Deputy Prime Minister, Rajendra Prasad the first President.',
  },
  {
    question: 'Which 1930 movement began with a march to the sea to make salt?',
    answers: ['The Dandi March', 'The Quit India Movement', 'The Khilafat Movement', 'The Swadeshi Movement'],
    correctIndex: 0,
    explanation:
      'Gandhi walked about 385 km from Sabarmati to Dandi in 1930 to break the salt tax, launching Civil Disobedience. Quit India came later, in 1942.',
  },
  {
    question: 'Who designed the tricolour the national flag is based on?',
    answers: ['Pingali Venkayya', 'Bal Gangadhar Tilak', 'Subhas Chandra Bose', 'Bhagat Singh'],
    correctIndex: 0,
    explanation:
      'Pingali Venkayya designed the tricolour adopted by the Congress in 1931. In July 1947 the spinning wheel at its centre was replaced by the Ashoka Chakra.',
  },
];

/** Banner headline shown when a checkpoint is cleared, one per checkpoint. */
export const CHEERS = [
  'Checkpoint cleared!',
  'Halfway up the mountain!',
  'One question from the summit!',
  'The summit is yours!',
];

/** Banner headline shown after a wrong answer, before the explanation. */
export const CORRECTION_TITLE = 'Not that one';

/**
 * Base seed for the answer-slot shuffle. Combined with the checkpoint index and
 * the attempt number, so a run is reproducible frame-for-frame (the screenshot
 * harness diffs across reloads) while still being different on every retry.
 */
export const SHUFFLE_SEED = 0x51a7f;
