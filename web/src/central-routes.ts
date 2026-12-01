export const workspaceRoot = "/workspace";
export const projectLink = (project: string) => `${workspaceRoot}/${encodeURIComponent(project)}`;
export const issueLink = (project: string, issue: string) => `${projectLink(project)}/${encodeURIComponent(issue)}`;
export const devicesLink = (project: string) => `${projectLink(project)}/-/devices`;

export function workspaceRoute(pathname: string) {
  try {
    const parts = pathname.replace(/\/$/, "").split("/").map(decodeURIComponent);
    const [, , project = "", issue = "", section] = parts;
    const devices = Boolean(project) && parts.length === 5 && issue === "-" && section === "devices";
    return { project, issue: devices ? "" : issue, devices };
  } catch {
    return { project: "", issue: "", devices: false };
  }
}
