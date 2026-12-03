export interface ProviderDeletion {
  connectionId: string;
  adapter?: string;
  status: "deleted" | "transient" | "unverified" | "provider_required";
}

export interface SessionDeletion {
  local: "deleted";
  providers: ProviderDeletion[];
}
