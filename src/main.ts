#!/usr/bin/env node
import { parseArgs } from "node:util";
import { open } from "./client.ts";
import { port } from "./config.ts";
import { Host, production } from "./host.ts";

const base = process.env.KEY_HOST ?? `http://127.0.0.1:${port()}`;

const usage = `usage: key [command] [args...]

  client           chat with a running host: start trajectories, stream them, browse past ones
  host             own the session and serve the graph

  -h, --help       this
`;

await main();

async function main(): Promise<void> {
  let values: { help: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      allowPositionals: true,
      options: { help: { type: "boolean", short: "h", default: false } },
    }));
  } catch (error) {
    return fail(`bad arguments: ${(error as Error).message}`);
  }

  const [command] = positionals;
  if (values.help) {
    process.stdout.write(usage);
    return;
  }

  switch (command ?? "client") {
    case "host":
      await host();
      break;
    case "client":
      await open(base);
      break;
    default:
      fail(`unknown command "${command}"`);
  }
}

async function host(): Promise<void> {
  const server = new Host(await production());
  await server.open();
  await server.listen();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      void server.close().then(
        () => process.exit(0),
        (error: unknown) => {
          console.error(error);
          process.exit(1);
        },
      );
    });
  }
}

function fail(message: string): void {
  process.stderr.write(`key: ${message}\n\n${usage}`);
  process.exitCode = 1;
}
