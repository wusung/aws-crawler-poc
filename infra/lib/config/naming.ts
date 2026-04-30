export class Naming {
  constructor(private readonly project: string, private readonly environment: string) {}

  resource(component: string): string {
    return `${this.project}-${this.environment}-${component}`;
  }

  ssmPath(...parts: string[]): string {
    return `/${this.project}/${this.environment}/${parts.join("/")}`;
  }

  bucket(component: string, accountId: string): string {
    return `${this.project}-${this.environment}-${component}-${accountId}`;
  }
}
