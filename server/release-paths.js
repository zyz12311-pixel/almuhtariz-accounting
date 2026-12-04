import path from 'node:path';

const environments = ['development', 'simulation', 'production', 'sandbox'];

export function releasePaths(root, environment) {
  if (environment === undefined) return { data: root };
  if (!environments.includes(environment)) throw new Error('Invalid ALMUHTARIZ_RELEASE_ENV');
  const directory = path.join(root, 'environments', environment);
  return {
    data: path.join(directory, 'data'),
    credentials: path.join(directory, 'zatca', 'credentials.dpapi'),
    environment,
  };
}
