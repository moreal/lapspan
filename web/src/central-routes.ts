export const workspaceRoot = "/workspace";
export const projectLink = (project: string) => `${workspaceRoot}/${encodeURIComponent(project)}`;
export const issueLink = (project: string, issue: string) => `${projectLink(project)}/${encodeURIComponent(issue)}`;
export const boardLink = (project: string) => `${projectLink(project)}/-/board`;
export const devicesLink = (project: string) => `${projectLink(project)}/-/devices`;
export const runtimeLink = devicesLink("-");
export const deviceSetupLink = (project: string) => `${devicesLink(project)}/register`;
export const executorSetupLink = (project: string) => `${devicesLink(project)}/executor`;
export const taskGroupsLink = `${workspaceRoot}/-/-/task-groups`;
export const myIssuesLink = `${workspaceRoot}/-/-/my-issues`;
export const notificationsLink = `${workspaceRoot}/-/-/notifications`;
export const allNotificationsLink = `${notificationsLink}/all`;
export const workLink = `${workspaceRoot}/-/-/work`;
export const attentionLink = `${workLink}/attention`;
export const taskGroupLink = (id: string) => `${taskGroupsLink}/${encodeURIComponent(id)}`;
export const implementationLink = (project: string, issue: string, id: string) =>
  `${issueLink(project, issue)}/implementation/${encodeURIComponent(id)}`;
export const reviewLink = (project: string, issue: string, id: string) =>
  `${issueLink(project, issue)}/review/${encodeURIComponent(id)}`;

interface WorkspaceRoute {
  project: string;
  issue: string;
  devices: boolean;
  board?: true;
  myIssues?: true;
  notifications?: "unread" | "all";
  runtimeSetup?: "register" | "executor";
  work?: "all" | "attention";
  taskGroups?: true;
  taskGroup?: string;
  implementation?: string;
  review?: string;
}

export function workspaceRoute(pathname: string): WorkspaceRoute {
  try {
    const parts = pathname.replace(/\/$/, "").split("/").map(decodeURIComponent);
    const [, , project = "", issue = "", section, id] = parts;
    if (project === "-" && issue === "-" && section === "notifications") {
      if (parts.length === 5) return { project: "", issue: "", devices: false, notifications: "unread" };
      if (parts.length === 6 && id === "all") return { project: "", issue: "", devices: false, notifications: "all" };
    }
    if (project === "-" && issue === "-" && section === "my-issues" && parts.length === 5) {
      return { project: "", issue: "", devices: false, myIssues: true };
    }
    if (project && project !== "-" && issue === "-" && section === "board" && parts.length === 5) {
      return { project, issue: "", devices: false, board: true };
    }
    if (project && issue === "-" && section === "devices") {
      if (parts.length === 5) return { project: project === "-" ? "" : project, issue: "", devices: true };
      if (project !== "-" && parts.length === 6 && (id === "register" || id === "executor")) {
        return { project, issue: "", devices: true, runtimeSetup: id };
      }
    }
    if (project === "-" && issue === "-" && section === "work") {
      if (parts.length === 5) return { project: "", issue: "", devices: false, work: "all" };
      if (parts.length === 6 && id === "attention") return { project: "", issue: "", devices: false, work: "attention" };
    }
    if (project === "-" && issue === "-" && section === "task-groups" && (parts.length === 5 || parts.length === 6 && id)) {
      return { project: "", issue: "", devices: false, taskGroups: true, taskGroup: id };
    }
    if (project && issue && section === "implementation" && parts.length === 6 && id) {
      return { project, issue, devices: false, implementation: id };
    }
    if (project && issue && section === "review" && parts.length === 6 && id) {
      return { project, issue, devices: false, review: id };
    }
    return { project, issue, devices: false };
  } catch {
    return { project: "", issue: "", devices: false };
  }
}
