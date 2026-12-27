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
        description="Permanently delete this organization and all its data. This cannot be undone."
        danger
      >
        <div className="flex items-center justify-between gap-6">
          <div>
            <p className="text-sm font-medium text-foreground">
              Delete this organization
            </p>
            <p className="text-sm text-muted-foreground">
              Its members, projects, agents, conversations, and scheduled jobs
              will be permanently removed.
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
