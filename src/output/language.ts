/**
 * Text for people follows the language of the terminal. JSON keeps its English
 * messages, so that scripts and agents see the same words everywhere.
 */
export function prefersChinese(env: NodeJS.ProcessEnv = process.env): boolean {
  const chosen =
    env.ALPHAFOX_LANG || env.LC_ALL || env.LC_MESSAGES || env.LANG || "";
  const locale = /^(C|POSIX)?(\.|$)/i.test(chosen)
    ? Intl.DateTimeFormat().resolvedOptions().locale
    : chosen;
  return /^zh/i.test(locale);
}

export function t(zh: string, en: string): string {
  return prefersChinese() ? zh : en;
}
