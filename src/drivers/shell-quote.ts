/** POSIX shell quoting for displayed commands. Commands are never executed through a shell. */
export function shellQuote(value: string): string {
  return /^[a-zA-Z0-9_@%+=:,./-]+$/.test(value)
    ? value
    : `'${value.replaceAll("'", "'\\''")}'`;
}
