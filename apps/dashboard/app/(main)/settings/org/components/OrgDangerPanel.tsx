"use client";

import { DeleteConfirmDialog } from "@/app/components/DeleteConfirmDialog";
import { Section } from "@/app/components/Section";
import { Button } from "@/app/components/ui/button";
import { useOrgRole } from "@/app/hooks/useOrgRole";
import { api } from "@broods/convex/_generated/api";
import type { Doc } from "@broods/convex/_generated/dataModel";
import { useMutation } from "convex/react";
import { useRouter } from "next/navigation";
import { useState } from "react";

interface Props {
  org: Doc<"orgs">;
}

export function OrgDangerPanel({ org }: Props): React.JSX.Element {
  const { role } = useOrgRole();
  const router = useRouter();
  const removeOrg = useMutation(api.org.orgs.remove);

  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  async function handleDelete(): Promise<void> {
    setDeleting(true);
    try {
      await removeOrg({ orgId: org._id });
      setDeleteOpen(false);
      router.replace("/");
    } catch (err) {
      setDeleting(false);
      throw err;
    }
  }

  return (
    <>
      <Section
        title="Delete organization"
        description="Permanently removes this org, its members, and all backend data."
        danger
      >
        <div className="flex items-center justify-between gap-6">
          <div>
            <p className="text-xs font-medium text-foreground">
              Delete organization
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              This deletes the broods account, agents, conversations, and
              scheduled jobs. The action cannot be undone.
            </p>
          </div>
          {role === "owner" && (
            <Button
              variant="destructive"
              size="sm"
              className="cursor-pointer"
              onClick={() => setDeleteOpen(true)}
            >
              Delete organization
            </Button>
          )}
        </div>
      </Section>

      <DeleteConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        resourceName={org.name}
        resourceType="organization"
        critical={true}
        onConfirm={handleDelete}
        isDeleting={deleting}
      />
    </>
  );
}
