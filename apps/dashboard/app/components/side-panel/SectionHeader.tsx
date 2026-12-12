export function SectionHeader({
  children,
}: {
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <span className="text-xs font-medium text-muted-foreground">
      {children}
    </span>
  );
}
