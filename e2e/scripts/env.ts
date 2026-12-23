export function readVariable(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required in e2e/.env`);
  return value;
}
