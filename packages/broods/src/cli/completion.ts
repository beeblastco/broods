export const COMPLETION_SHELLS = ["bash", "zsh", "fish"] as const;
export const COMPLETION_HELP = `Usage: broods completion <bash|zsh|fish>

Prints a script that completes commands, their verbs and the global flags.

  bash   echo 'source <(broods completion bash)' >> ~/.bashrc
  zsh    echo 'source <(broods completion zsh)' >> ~/.zshrc   (after compinit)
  fish   broods completion fish > ~/.config/fish/completions/broods.fish`;

const FLAGS = [
  "--project",
  "--stage",
  "--base-url",
  "--dashboard-url",
  "--quiet",
  "--verbose",
  "--json",
  "--help",
];

type CompletionShell = (typeof COMPLETION_SHELLS)[number];

// `verbs` lists what may follow a command; a command missing there takes free arguments.
export function completionScript(
  shell: string | undefined,
  commands: readonly string[],
  verbs: Record<string, readonly string[]>,
): string {
  if (!isShell(shell))
    throw new Error(`Pick a shell: bash, zsh or fish.\n\n${COMPLETION_HELP}`);
  const withVerbs = Object.entries(verbs).map(
    ([command, list]): [string, string] => [command, list.join(" ")],
  );

  return {
    bash: bashScript,
    fish: fishScript,
    zsh: zshScript,
  }[shell]([...commands].sort().join(" "), withVerbs);
}

function bashScript(commands: string, withVerbs: [string, string][]): string {
  return `_broods() {
  local cur="\${COMP_WORDS[COMP_CWORD]}" verbs="" word
  local -a before=()
  if [[ "$cur" == -* ]]; then
    COMPREPLY=($(compgen -W "${FLAGS.join(" ")}" -- "$cur"))
    return
  fi
  for word in "\${COMP_WORDS[@]:1:COMP_CWORD-1}"; do
    [[ "$word" == --quiet || "$word" == --verbose ]] || before+=("$word")
  done
  if [[ \${#before[@]} -eq 0 ]]; then
    COMPREPLY=($(compgen -W "${commands}" -- "$cur"))
    return
  fi
  case "\${before[0]}" in
${withVerbs.map(([command, list]): string => `    ${command}) verbs="${list}" ;;`).join("\n")}
  esac
  if [[ \${#before[@]} -eq 1 && -n "$verbs" ]]; then
    COMPREPLY=($(compgen -W "$verbs" -- "$cur"))
  fi
}
complete -o default -F _broods broods
`;
}

function fishScript(commands: string, withVerbs: [string, string][]): string {
  return [
    `complete -c broods -n __fish_use_subcommand -f -a "${commands}"`,
    ...withVerbs.map(
      ([command, list]): string =>
        `complete -c broods -n "__fish_seen_subcommand_from ${command}; and not __fish_seen_subcommand_from ${list}" -f -a "${list}"`,
    ),
    ...FLAGS.map(
      (flag): string => `complete -c broods -l ${flag.replace(/^--/, "")}`,
    ),
    "",
  ].join("\n");
}

function isShell(shell: string | undefined): shell is CompletionShell {
  return COMPLETION_SHELLS.some((known): boolean => known === shell);
}

function zshScript(commands: string, withVerbs: [string, string][]): string {
  return `#compdef broods
_broods() {
  local -a verbs before
  if [[ $PREFIX == -* ]]; then
    compadd -- ${FLAGS.join(" ")}
    return
  fi
  before=(\${words[2,CURRENT-1]:#--(quiet|verbose)})
  if (( $#before == 0 )); then
    compadd -- ${commands}
    return
  fi
  case $before[1] in
${withVerbs.map(([command, list]): string => `    ${command}) verbs=(${list}) ;;`).join("\n")}
  esac
  if (( $#before == 1 && $#verbs > 0 )); then
    compadd -a verbs
  else
    _files
  fi
}
if [[ "$funcstack[1]" == "_broods" ]]; then
  _broods "$@"
else
  compdef _broods broods
fi
`;
}
