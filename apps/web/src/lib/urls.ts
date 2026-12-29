export function safeGitHubUrl(url?: string | null): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'github.com' || parsed.hostname === 'www.github.com')
    ) {
      return parsed.toString();
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function safeAvatarUrl(url?: string | null): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'avatars.githubusercontent.com' ||
        parsed.hostname.endsWith('.githubusercontent.com'))
    ) {
      return parsed.toString();
    }
    return undefined;
  } catch {
    return undefined;
  }
}
