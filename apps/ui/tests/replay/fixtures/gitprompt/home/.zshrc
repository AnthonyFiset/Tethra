# A stand-in for the common "arrow, directory, git:(branch)" theme: the prompt
# is built by command substitution each time it is drawn.
autoload -U colors && colors
setopt prompt_subst
git_prompt_info() {
  local ref
  ref=$(command git symbolic-ref --short HEAD 2>/dev/null) || return 0
  print -n "%{$fg_bold[blue]%}git:(%{$fg[red]%}${ref}%{$fg_bold[blue]%})%{$reset_color%} "
}
PROMPT='%{$fg_bold[green]%}➜%{$reset_color%}  %{$fg[cyan]%}%c%{$reset_color%} $(git_prompt_info)'
