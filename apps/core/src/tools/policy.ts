import { ToolError } from './workspace.ts';

// What commands may do, in every permission mode. These are patterns on text, so they catch
// accidents and the usual tricks, not a determined attacker: that is the sandbox's job (phase 2).

/** Never run, not even after a yes: there is no way back. */
const NEVER: Array<[RegExp, string]> = [
  [/\brm\s+(?:-{1,2}[a-z-]+\s+)*-[a-z]*r[a-z]*\s+(?:-{1,2}[a-z-]+\s+)*["']?(?:\/|~|\$home|\$\{home\}|[a-z]:[\\/]?)(?:\/?\*)?["']?(?:\s|;|&|\||$)/i, 'deletes a whole drive or home folder'],
  [/\b(?:remove-item|rm|ri|del|erase|rd|rmdir)\b(?=[^\n;|]*\s(?:-r\w*|\/s)\b)[^\n;|]*\s["']?(?:[a-z]:[\\/]?\*?|~[\\/]?\*?|\$home|\$env:(?:userprofile|systemroot|systemdrive)|%(?:userprofile|systemroot|systemdrive)%)[\\/]?\*?["']?(?:\s|;|&|\||$)/i, 'deletes a whole drive or home folder'],
  [/\bformat(?:\.com)?\s+[a-z]:|\bformat-volume\b|\bclear-disk\b/i, 'formats a drive'],
  [/(?:^|[\s;&|])(?:diskpart|mkfs(?:\.\w+)?|fdisk|wipefs)(?:\s|$)/i, 'changes disk partitions'],
  [/\bdd\b[^\n]*\bof=\/dev\//i, 'writes over a disk'],
  [/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}/, 'freezes the computer'],
  [/\breg(?:\.exe)?\s+delete\s+["']?hk(?:lm|ey_local_machine)/i, 'deletes system settings'],
  [/\bbcdedit\b|\bvssadmin\b[^\n]*\bdelete\b|\bcipher\s+\/w\b/i, 'removes start-up settings or backups'],
];

/** The user is asked, in Auto and Off too. */
const ALWAYS_ASK: Array<[RegExp, string]> = [
  [/\b(?:iex|invoke-expression)\b|\|\s*(?:sh|bash|zsh|pwsh|powershell|python3?|node)\b|-e(?:nc|ncodedcommand)\b\s/i, 'runs text as a program'],
  [/(?:\.hermione\b|\.env\b|\bid_(?:rsa|ed25519|ecdsa)\b|\.(?:pem|pfx|p12|kdbx)\b|\.npmrc|\.ssh\b|\.aws\b|git-credentials|credentials\.json|\bcmdkey\b|credential ?manager|\bcredread|\bsecret-tool\b|\bkeyring\b|\bvaultcmd\b|protecteddata|[\\/]login data\b)/i, 'touches stored keys or passwords'],
  [/\b(?:shutdown|restart-computer|stop-computer|reboot|poweroff)\b/i, 'turns off or restarts the computer'],
  [/\bgit\b[^\n;|&]*\bpush\b|\b(?:npm|pnpm|yarn)\s+publish\b|\bdocker\s+push\b|\bgh\s+(?:pr|release|issue|repo)\s+(?:create|merge|edit|delete|comment)\b/i, 'publishes something'],
  [/\bgit\b[^\n;|&]*\b(?:reset\s+--hard|clean\s+-\w*f|checkout\s+(?:--\s|\.)|restore\b|stash\s+(?:drop|clear)|branch\s+-D\b)/, 'throws away changes'],
  [/\b(?:remove-item|rmdir|rd|del|erase)\b|(?:^|[\s;&|])(?:rm|ri)\s|\bfind\b[^\n]*-delete\b/i, 'deletes files'],
  [/\b(?:taskkill|stop-process|spps|pkill|killall|kill)\b/i, 'stops programs'],
  [/\b(?:net\s+(?:user|localgroup)|new-localuser|useradd|passwd|sudo|runas)\b|-verb\s+runas/i, 'uses administrator rights or changes accounts'],
  [/\b(?:set-executionpolicy|netsh|set-mppreference|add-mppreference|schtasks|register-scheduledtask|crontab|systemctl|new-service|sc(?:\.exe)?\s+(?:create|stop|delete|config)|reg(?:\.exe)?\s+(?:add|delete|import))\b|\bhk(?:lm|cu):/i, 'changes system settings'],
  [/\b(?:choco|winget|scoop|apt|apt-get|dnf|pacman|snap)\s+(?:install|uninstall|remove|upgrade)\b|\bnpm\b[^\n;|&]*\s(?:-g|--global)\b/i, 'installs or removes programs on the computer'],
  [/\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|start-bitstransfer|scp|sftp|ftp|ssh|nc|ncat)\b/i, 'uses the network'],
];

/** Plain look-only commands. One command, with nothing in it that a shell treats specially. */
const ARG = String.raw`(?:\s+(?!-{0,2}(?:output|ext-diff|exec|c)\b)[\w.=~^-]+(?:[\\/](?![\\/])[\w.=~^-]*)*)*`;
const LOOKS_ONLY = new RegExp(String.raw`^\s*(?:(?:node|npm|npx|pnpm|yarn|python3?|py|git|cargo|rustc|go|java|dotnet|docker)\s+(?:--version|-v|-V|version)|git\s+(?:status|log|diff)${ARG}|(?:ls|dir|get-childitem|pwd|get-location|get-date|whoami|hostname))\s*$`, 'i');

export function screen(command: string): { risk: 'low' | 'check' | 'high'; why?: string } {
  for (const [re, why] of NEVER) if (re.test(command)) throw new ToolError(`This is never run, because it ${why}. Tell the user to do it themselves if they really want it.`);
  for (const [re, why] of ALWAYS_ASK) if (re.test(command)) return { risk: 'high', why };
  return { risk: LOOKS_ONLY.test(command) ? 'low' : 'check' };
}
