"use client";

import { GitHubLogo } from "@/app/components/GitHubLogo";
import { Button } from "@/app/components/ui/button";
import { Label } from "@/app/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/app/components/ui/select";
import { toErrorMessage } from "@/app/lib/errors";
import { api } from "@broods/convex/_generated/api";
import type { Id } from "@broods/convex/_generated/dataModel";
import { useAction, useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { useEffect, useRef, useState } from "react";

type Repo = FunctionReturnType<typeof api.github.listRepos>[number];

type Root = FunctionReturnType<typeof api.github.inspectRepo>["roots"][number];

type Installation = FunctionReturnType<
  typeof api.github.status
>["installations"][number];

/** The repo and `broods/` folder a link deploys from. */
export interface RepoChoice {
  installationId: number;
  repoId: number;
  fullName: string;
  rootDirectory: string;
  /** The repo's branches, its default first. */
  branches: string[];
}

/**
 * Picks a repo from the org's GitHub accounts and the folder holding its
 * `broods/`, which Broods finds by scanning the default branch. Used by the
 * create dialog's Import tab and the project's Git settings.
 */
export function RepoPicker({
  projectId,
  value,
  onChange,
}: {
  /** Absent while the project is still being created. */
  projectId?: Id<"projects">;
  value: RepoChoice | null;
  onChange: (choice: RepoChoice | null) => void;
}): React.JSX.Element {
  const status = useQuery(api.github.status, { projectId: projectId });
  const listRepos = useAction(api.github.listRepos);
  const inspectRepo = useAction(api.github.inspectRepo);
  const [repos, setRepos] = useState<Repo[] | null>(null);
  const [roots, setRoots] = useState<Root[] | null>(null);
  // The repo the select shows; `value` stays null until its scan lands.
  const [picked, setPicked] = useState<string | null>(
    value ? String(value.repoId) : null,
  );
  const latestPick = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const installationCount = status?.installations.length ?? 0;
  const canLink = status?.canLink ?? false;

  // oxlint-disable-next-line broods/no-unreasoned-state-sync -- fetches the repos GitHub lets the app see
  useEffect(() => {
    if (installationCount === 0 || !canLink) return;
    let cancelled = false;
    listRepos({ projectId: projectId })
      .then((list): void => {
        if (!cancelled) setRepos(list);
      })
      .catch((err: unknown): void => {
        if (!cancelled) setError(toErrorMessage(err));
      });

    return () => {
      cancelled = true;
    };
  }, [canLink, installationCount, listRepos, projectId]);

  // Publishes the choice only once its scan lands, and only for the latest pick.
  async function pickRepo(repoKey: string): Promise<void> {
    const repo = repos?.find((entry) => String(entry.repoId) === repoKey);
    if (!repo) return;
    const pick = ++latestPick.current;
    setPicked(repoKey);
    setRoots(null);
    setError(null);
    onChange(null);
    try {
      const inspected = await inspectRepo({
        projectId: projectId,
        installationId: repo.installationId,
        repoId: repo.repoId,
      });
      if (pick !== latestPick.current) return;
      setRoots(inspected.roots);
      // Only a folder that holds broods/ can be linked.
      if (inspected.roots.length === 0) return;
      onChange({
        installationId: repo.installationId,
        repoId: repo.repoId,
        fullName: repo.fullName,
        rootDirectory: inspected.roots[0]?.rootDirectory ?? "",
        branches: inspected.branches,
      });
    } catch (err) {
      if (pick === latestPick.current) setError(toErrorMessage(err));
    }
  }

  if (status === undefined) {
    return <p className="text-sm text-muted-foreground">Loading…</p>;
  }
  if (!canLink) {
    return (
      <p className="text-sm text-muted-foreground">
        Linking a repo needs the keys:write permission on this project.
      </p>
    );
  }
  if (installationCount === 0) {
    return (
      <ConnectGitHubButton
        hint="Connect a GitHub account to import its repos."
        disabled={!status.canConnect}
      />
    );
  }

  return (
    <div className="grid gap-3">
      <div className="grid gap-1">
        <Label htmlFor="repo-picker" variant="muted">
          Repository
        </Label>
        <Select
          items={(repos ?? []).map((repo) => ({
            value: String(repo.repoId),
            label: repo.fullName,
          }))}
          value={picked}
          onValueChange={(next) => {
            if (next !== null) void pickRepo(next);
          }}
        >
          <SelectTrigger
            id="repo-picker"
            className="w-full cursor-pointer"
            disabled={repos === null}
          >
            <SelectValue
              placeholder={repos === null ? "Loading repos…" : "Pick a repo"}
            />
          </SelectTrigger>
          <SelectContent>
            {(repos ?? []).map((repo) => (
              <SelectItem
                key={repo.repoId}
                value={String(repo.repoId)}
                className="cursor-pointer"
              >
                {repo.fullName}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {picked && roots === null && !error && (
        <p className="text-sm text-muted-foreground">Scanning for broods/…</p>
      )}
      {roots !== null && (
        <RootField value={value} roots={roots} onChange={onChange} />
      )}
      <RepoAccess
        installations={status.installations}
        webUrl={status.webUrl ?? "https://github.com"}
      />
      {status.canConnect && <ConnectGitHubButton label="Add GitHub account" />}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

/** Signs in to GitHub to connect the org's accounts; GitHub returns to this page. */
export function ConnectGitHubButton({
  label = "Connect GitHub",
  hint,
  disabled = false,
}: {
  label?: string;
  /** Why to connect, shown above the button. */
  hint?: string;
  disabled?: boolean;
}): React.JSX.Element {
  const begin = useMutation(api.github.begin);
  const [error, setError] = useState<string | null>(null);

  async function connect(): Promise<void> {
    setError(null);
    try {
      const { url } = await begin({
        returnTo: `${window.location.pathname}${window.location.search}`,
      });
      window.location.assign(url);
    } catch (err) {
      setError(toErrorMessage(err));
    }
  }

  return (
    <div className="grid justify-items-start gap-1">
      {hint && <p className="text-sm text-muted-foreground">{hint}</p>}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className={disabled ? "cursor-not-allowed" : "cursor-pointer"}
        disabled={disabled}
        onClick={() => void connect()}
      >
        <GitHubLogo className="size-3.5" />
        {label}
      </Button>
      {disabled && (
        <p className="text-sm text-muted-foreground">
          Ask an organization admin to connect GitHub.
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

// Where a missing repo is fixed: each connected account's Broods App settings on GitHub.
function RepoAccess({
  installations,
  webUrl,
}: {
  installations: Installation[];
  webUrl: string;
}): React.JSX.Element {
  return (
    <p className="text-sm text-muted-foreground">
      Repo missing? Choose which repos Broods can reach on GitHub:{" "}
      {installations.map((installation, index) => (
        <span key={installation.installationId}>
          {index > 0 && ", "}
          <a
            href={
              installation.accountType === "Organization"
                ? `${webUrl}/organizations/${installation.login}/settings/installations/${installation.installationId}`
                : `${webUrl}/settings/installations/${installation.installationId}`
            }
            target="_blank"
            rel="noreferrer"
            className="cursor-pointer underline-offset-2 hover:underline"
          >
            {installation.login}
          </a>
        </span>
      ))}
    </p>
  );
}

// What the scan found: no broods/ (nothing to link), one folder, or a pick between several.
function RootField({
  value,
  roots,
  onChange,
}: {
  value: RepoChoice | null;
  roots: Root[];
  onChange: (choice: RepoChoice) => void;
}): React.JSX.Element | null {
  if (roots.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No broods/ folder on its default branch. Add one and pick the repo
        again, or start with New repo.
      </p>
    );
  }
  if (!value) return null;
  if (roots.length === 1) {
    return (
      <p className="text-sm text-muted-foreground">
        Found broods/ in {roots[0]?.rootDirectory || "the repo root"}.
      </p>
    );
  }

  return (
    <div className="grid gap-1">
      <Label htmlFor="repo-root" variant="muted">
        Folder holding broods/
      </Label>
      <Select
        items={roots.map((root) => ({
          value: root.rootDirectory,
          label: root.rootDirectory || "/",
        }))}
        value={value.rootDirectory}
        onValueChange={(next) => {
          if (next !== null) onChange({ ...value, rootDirectory: next });
        }}
      >
        <SelectTrigger id="repo-root" className="w-full cursor-pointer">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {roots.map((root) => (
            <SelectItem
              key={root.rootDirectory}
              value={root.rootDirectory}
              className="cursor-pointer"
            >
              {root.rootDirectory || "/"}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
