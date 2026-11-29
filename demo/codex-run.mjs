import { spawn } from 'node:child_process';

export const model = 'gpt-6.2-sol';

export function runCodex(directory, prompt, fixtureEnv, options = {}) {
  return new Promise((resolve, reject) => {
    const args = ['exec', '--ignore-user-config', ...(options.persistent ? [] : ['--ephemeral']),
      '--skip-git-repo-check', '--sandbox', fixtureEnv ? 'workspace-write' : 'read-only',
      ...(fixtureEnv ? ['-c', 'sandbox_workspace_write.network_access=true'] : []), '--json', '-C', directory,
      '-m', model, '-c', 'model_reasoning_effort="low"', ...(options.args ?? []),
      ...(options.resumeId ? ['resume', options.resumeId] : []), prompt];
    const child = spawn('codex', args, {
      cwd: directory, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...fixtureEnv },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), 120_000);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      const events = stdout.trim().split('\n').flatMap(line => {
        try { return [JSON.parse(line)]; } catch { return []; }
      });
      const completed = events.filter(event => event.type === 'item.completed');
      const output = completed.filter(event => event.item.type === 'agent_message').at(-1)?.item.text;
      const usage = events.find(event => event.type === 'turn.completed')?.usage;
      resolve({ code, runId: events.find(event => event.type === 'thread.started')?.thread_id ?? options.resumeId ?? null,
        usage: usage ?? null, output: output ?? null,
        toolCalls: completed.filter(event => event.item.type === 'command_execution').length,
        ...(options.args && { mcpCalls: completed.filter(event => event.item.type === 'mcp_tool_call')
          .map(event => ({ tool: event.item.tool, status: event.item.status })) }),
        ...(fixtureEnv && { commands: completed.filter(event => event.item.type === 'command_execution').map(({item}) =>
          ({ command: item.command, exitCode: item.exit_code, output: item.aggregated_output })) }),
        ...(code !== 0 && { error: events.find(event => event.type === 'error')?.message ??
          stderr.split('\n').find(line => /error:/i.test(line)) ?? 'harness did not complete' }),
      });
    });
  });
}
