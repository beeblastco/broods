/**
 * A key or token as a header carries it: without the line break a file ends in. One no header can
 * carry throws here, because `fetch` would name the whole header, key included, in its error.
 */
export function headerCredential(value: string): string;
export function headerCredential(value: string | undefined): string | undefined;
export function headerCredential(
  value: string | undefined,
): string | undefined {
  const credential = value?.trim();
  if (credential && !/^[\x21-\x7e]+$/.test(credential))
    throw new Error(
      "The Broods key or token holds a space, a line break or another character none has.",
    );

  return credential;
}
