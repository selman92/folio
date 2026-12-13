// What the mail form needs to know about an address before connecting. The core decides for
// real (`mail::password_target`, `mail/imap.rs`); keep these in step with `known_server` and
// `microsoft` there.

/** The mail server Folio uses for a provider it knows, by address domain. */
export function knownMailServer(domain: string): string | null {
  switch (domain.toLowerCase()) {
    case 'gmail.com':
    case 'googlemail.com':
      return 'imap.gmail.com';
    case 'icloud.com':
    case 'me.com':
    case 'mac.com':
      return 'imap.mail.me.com';
    case 'yahoo.com':
      return 'imap.mail.yahoo.com';
    case 'fastmail.com':
      return 'imap.fastmail.com';
    default:
      return null;
  }
}

/** Outlook.com and Hotmail: Microsoft no longer accepts passwords from mail apps there. */
export function isMicrosoftMail(domain: string): boolean {
  const labels = domain.toLowerCase().split('.');
  const brand = ['outlook', 'hotmail', 'live', 'msn'].includes(labels[0]);
  return brand && (labels.length === 2 || (labels.length === 3 && ['co', 'com'].includes(labels[1])));
}

/** A host name as the core accepts it: dot-separated labels, no IP address, no port. */
export function isMailServerName(host: string): boolean {
  const labels = host.trim().replace(/\.$/, '').toLowerCase().split('.');
  return (
    labels.length >= 2 &&
    labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) &&
    !/^\d+$/.test(labels[labels.length - 1])
  );
}

/** `local@domain` with the characters the core accepts; returns the domain, or null. */
export function mailDomain(address: string): string | null {
  const m = /^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~.]{1,64}@([A-Za-z0-9.-]+)$/.exec(address.trim());
  return m && isMailServerName(m[1]) ? m[1].toLowerCase() : null;
}
