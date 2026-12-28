const service = "ai-app-jumpstart.cli-auth";

export type CliCredentialStore = {
  get(profile: string): Promise<string | null>;
  set(profile: string, value: string): Promise<void>;
  remove(profile: string): Promise<void>;
};

async function withEntry<Result>(
  profile: string,
  operation: (entry: import("@napi-rs/keyring").AsyncEntry) => Promise<Result>,
): Promise<Result> {
  try {
    const { AsyncEntry } = await import("@napi-rs/keyring");
    const entry = new AsyncEntry(service, profile, { linux: { store: "secret-service" } });
    return await operation(entry);
  } catch (error) {
    if ((error as { code?: string } | null)?.code === "TooLong") {
      throw new Error("The operating system credential store cannot hold this session. Use APP_API_TOKEN for this deployment.");
    }
    throw new Error("The operating system credential store is unavailable. Unlock it and retry, or set APP_API_TOKEN.");
  }
}

export const osCredentialStore: CliCredentialStore = {
  get: profile => withEntry(profile, entry => entry.getPassword()),
  set: (profile, value) => withEntry(profile, entry => entry.setPassword(value)),
  remove: profile => withEntry(profile, async entry => { await entry.deletePassword(); }),
};
