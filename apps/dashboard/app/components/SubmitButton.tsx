"use client";

import { Button } from "@/app/components/ui/button";
import { useFormStatus } from "react-dom";

/** A form's submit button, off while the form's action runs so one press sends one request. */
export function SubmitButton({
  children,
}: {
  children: React.ReactNode;
}): React.JSX.Element {
  const { pending } = useFormStatus();

  return (
    <Button
      type="submit"
      disabled={pending}
      className={pending ? "cursor-not-allowed" : "cursor-pointer"}
    >
      {children}
    </Button>
  );
}
