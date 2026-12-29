export function isCoreWorkspace(id: string): boolean {
  return /^hc[0-9a-f]{32}$/.test(id);
}

export function isCorePane(id: string): boolean {
  const [workspace, address, extra] = id.split(":");
  return extra === undefined && isCoreWorkspace(workspace) && /^t[1-9][0-9bcdfghjkmnpqrstvwxyz]*$/.test(address);
}

/** Both Herdr transports qualify the local pane address by workspace. */
export function isHerdrPaneId(value: string | undefined): boolean {
  return (
    typeof value === "string" &&
    (isCorePane(value.trim()) || /^w[0-9a-z]+:p[0-9a-z]+$/i.test(value.trim()))
  );
}
