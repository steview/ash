/**
 * Text that agents wrote, made safe to show in a terminal: without control
 * characters, which could rewrite what is on the screen.
 */
export const plain = (text: string): string =>
  // eslint-disable-next-line no-control-regex
  text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");

/** The same, on one line. */
export const oneLine = (text: string): string => plain(text.replace(/\s+/g, " ")).trim();
