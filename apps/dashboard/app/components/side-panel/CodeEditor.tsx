"use client";

import { javascript } from "@codemirror/lang-javascript";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import CodeMirror, { EditorView } from "@uiw/react-codemirror";
import { useCallback, useMemo } from "react";

export type CodeLanguage = "javascript" | "typescript" | "plain";

const FONT = EditorView.theme({
  ".cm-scroller": {
    fontFamily: "var(--font-mono)",
    fontSize: "var(--text-mono)",
  },
});

const EXTENSIONS = {
  javascript: [FONT, javascript()],
  typescript: [FONT, javascript({ jsx: true, typescript: true })],
  plain: [FONT],
};

// The code samples' `--color-code-*` tokens, dark in both themes like the samples.
const THEME = [
  EditorView.theme(
    {
      "&": {
        backgroundColor: "var(--color-code-background)",
        color: "var(--color-code-foreground)",
      },
      ".cm-content": { caretColor: "var(--color-code-foreground)" },
      ".cm-cursor, .cm-dropCursor": {
        borderLeftColor: "var(--color-code-foreground)",
      },
      ".cm-gutters": {
        backgroundColor: "var(--color-code-background)",
        border: "none",
        color: "var(--color-code-comment)",
      },
      ".cm-activeLine, .cm-activeLineGutter": {
        backgroundColor:
          "color-mix(in oklab, var(--color-code-foreground) 10%, transparent)",
      },
      "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground":
        {
          backgroundColor:
            "color-mix(in oklab, var(--color-code-keyword) 35%, transparent)",
        },
      ".cm-tooltip, .cm-panels": {
        backgroundColor: "var(--popover)",
        color: "var(--popover-foreground)",
      },
    },
    { dark: true },
  ),
  syntaxHighlighting(
    HighlightStyle.define([
      { tag: tags.comment, color: "var(--color-code-comment)" },
      {
        tag: [tags.keyword, tags.operatorKeyword, tags.modifier],
        color: "var(--color-code-keyword)",
      },
      {
        tag: [tags.string, tags.special(tags.string), tags.regexp],
        color: "var(--color-code-string)",
      },
      {
        tag: [tags.number, tags.bool, tags.null, tags.atom],
        color: "var(--color-code-number)",
      },
      {
        tag: [
          tags.function(tags.variableName),
          tags.function(tags.propertyName),
          tags.typeName,
          tags.className,
        ],
        color: "var(--color-code-function)",
      },
      { tag: tags.propertyName, color: "var(--color-code-variable)" },
    ]),
  ),
];

// Formatting lives in `@/app/lib/formatSource`, so importing it never pulls in CodeMirror.
export function CodeEditor({
  value,
  onChange,
  readOnly,
  language = "javascript",
  height = "360px",
}: {
  value: string;
  onChange: (next: string) => void;
  readOnly?: boolean;
  language?: CodeLanguage;
  height?: string;
}): React.JSX.Element {
  const handleChange = useCallback(
    (next: string) => {
      onChange(next);
    },
    [onChange],
  );
  const basicSetup = useMemo(
    () => ({
      lineNumbers: true,
      foldGutter: false,
      highlightActiveLine: !readOnly,
      highlightActiveLineGutter: !readOnly,
      autocompletion: !readOnly,
    }),
    [readOnly],
  );

  return (
    <div className="h-full overflow-hidden rounded-md border border-input bg-code-background">
      <CodeMirror
        value={value}
        onChange={handleChange}
        readOnly={readOnly}
        editable={!readOnly}
        theme={THEME}
        extensions={EXTENSIONS[language]}
        basicSetup={basicSetup}
        height={height}
      />
    </div>
  );
}
