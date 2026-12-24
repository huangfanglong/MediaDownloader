/**
 * A mark that ties one request of this extension to what the browser reports about it.
 *
 * Two requests for the same address look alike in web request events, also when they belong to
 * different downloads. The mark tells them apart. It travels as the fragment of the URL: the browser
 * keeps that in its events and matches rules against it, but sends it to no server and shows it to
 * no page.
 */
const MARKED = /#(md-[0-9a-f-]{36})$/u;

export const newRequestMark = (): string => `md-${crypto.randomUUID()}`;

/** `href` as an address to request; its own fragment means nothing to a server. */
export const withoutFragment = (href: string): string => href.split("#", 1)[0] ?? href;

export const withMark = (href: string, mark: string): string => `${withoutFragment(href)}#${mark}`;

/** The mark of an address, when one of our own requests uses it. */
export const markOf = (href: string): string | undefined => MARKED.exec(href)?.[1];
