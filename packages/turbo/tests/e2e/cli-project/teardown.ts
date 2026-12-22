/** Takes as long as cli.spec.ts asks to end the run. */
export default async function teardown(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, Number(process.env.CLI_PROJECT_TEARDOWN)));
  console.log('the teardown ended');
}
