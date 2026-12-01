export const workspaceRoot = "/workspace";
export const projectLink = (project: string) => `${workspaceRoot}/${encodeURIComponent(project)}`;
export const issueLink = (project: string, issue: string) => `${projectLink(project)}/${encodeURIComponent(issue)}`;
export const devicesLink = (project: string) => `${projectLink(project)}/-/devices`;
export const taskGroupsLink = `${workspaceRoot}/-/-/task-groups`;
export const taskGroupLink = (id: string) => `${taskGroupsLink}/${encodeURIComponent(id)}`;
export const implementationLink = (project: string, issue: string, id: string) =>
  `${issueLink(project, issue)}/implementation/${encodeURIComponent(id)}`;

export function workspaceRoute(pathname: string) {
  try {
    const parts = pathname.replace(/\/$/, "").split("/").map(decodeURIComponent);
    const [, , project = "", issue = "", section, id] = parts;
    const devices = Boolean(project) && parts.length === 5 && issue === "-" && section === "devices";
    if (project === "-" && issue === "-" && section === "task-groups" && (parts.length === 5 || parts.length === 6 && id)) {
      return { project: "", issue: "", devices: false, taskGroups: true, taskGroup: id };
    }
    if (project && issue && section === "implementation" && parts.length === 6 && id) {
      return { project, issue, devices: false, implementation: id };
    }
    return { project, issue: devices ? "" : issue, devices };
  } catch {
    return { project: "", issue: "", devices: false };
  }
}
