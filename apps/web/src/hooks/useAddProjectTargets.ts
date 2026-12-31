import { useAtomValue } from "@effect/atom-react";
import { canCreateProjectInEnvironment } from "@t3tools/client-runtime/operations/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";

import type { EnvironmentOption } from "../components/BranchToolbar.logic";
import { environmentIdsKey } from "../state/environmentAtomList";
import { useEnvironments } from "../state/environments";
import { peerLinkListsAtom, usePeerLinkHosts } from "../state/peerLinks";
import { useEnvironmentsWithScope } from "../state/session";

export type AddProjectTarget = Pick<
  EnvironmentOption,
  "environmentId" | "label" | "machine" | "linked"
>;

/**
 * Connected machines that do not have the project yet and can clone it, then the machines
 * reachable only through another machine's link, which the dialog connects to first.
 * `projectEnvironments` is the project's current machine list, from
 * `useLogicalProjectEnvironments`. Projects without a git remote get none.
 */
export function useAddProjectTargets(
  project: EnvironmentProject | null,
  projectEnvironments: readonly Pick<EnvironmentOption, "environmentId" | "linked">[] | undefined,
): readonly AddProjectTarget[] {
  const { environments } = useEnvironments();
  const canClone = useEnvironmentsWithScope(environments, AuthSourceControlWriteScope);
  const remoteUrl = project?.repositoryIdentity?.locator.remoteUrl;
  // Listing asks every linked machine whether it answers, so only projects that
  // could clone anywhere are worth asking for.
  const linkHosts = usePeerLinkHosts();
  const hosts = remoteUrl ? linkHosts : [];
  const lists = useAtomValue(
    peerLinkListsAtom(environmentIdsKey(hosts.map((host) => host.environmentId))),
  );
  if (!remoteUrl || !project) return [];
  // Picker lists can carry linked machines as options; not being connected, they
  // do not have the project, so they never count as having it here.
  const hasProject = new Set([
    project.environmentId,
    ...(projectEnvironments ?? [])
      .filter((env) => env.linked === undefined)
      .map((env) => env.environmentId),
  ]);
  const targets = environments
    .filter(
      (environment) =>
        !hasProject.has(environment.environmentId) &&
        canClone.has(environment.environmentId) &&
        canCreateProjectInEnvironment(environment.connection.phase) &&
        environment.serverConfig !== null,
    )
    .map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      pinned: environment.pinned,
      machine: resolveEnvironmentMachineKind(environment.serverConfig),
    }))
    .toSorted((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return a.label.localeCompare(b.label) || a.environmentId.localeCompare(b.environmentId);
    });
  const catalogIds = new Set(environments.map((environment) => environment.environmentId));
  const linkedTargets = hosts
    .flatMap((host, index) => {
      const list = lists[index];
      if (list?._tag !== "Success") return [];
      return list.value.links
        .filter(
          (link) => !catalogIds.has(link.environmentId) && !hasProject.has(link.environmentId),
        )
        .map((link) => ({
          environmentId: link.environmentId,
          label: link.label,
          machine: resolveEnvironmentMachineKind(null),
          linked: { viaEnvironmentId: host.environmentId, status: link.status },
        }));
    })
    .toSorted(
      (a, b) => a.label.localeCompare(b.label) || a.environmentId.localeCompare(b.environmentId),
    );
  return [...targets, ...linkedTargets];
}
