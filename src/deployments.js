// デプロイの一覧 API は、作成・更新・削除の反映が遅れることがある(実測で1分以上)。
// 一覧だけを信じると、初回の直後の再デプロイで既存を見落とし、別の URL を作ってしまう。
// そこで、このサーバーが行った操作をしばらく覚えておき、一覧に重ねる。
const KEEP_MS = 30 * 60_000;

export class Deployments {
  #recent = new Map(); // scriptId → Map(deploymentId → { deployment | null(削除済み), at })

  constructor(google) { this.google = google; }

  #remember(id, deploymentId, deployment) {
    if (!this.#recent.has(id)) this.#recent.set(id, new Map());
    this.#recent.get(id).set(deploymentId, { deployment, at: Date.now() });
  }

  async list(id) {
    const merged = new Map((await this.google.listDeployments(id)).map((d) => [d.deploymentId, d]));
    const recent = this.#recent.get(id) ?? new Map();
    for (const [deploymentId, { deployment, at }] of recent) {
      if (Date.now() - at > KEEP_MS) { recent.delete(deploymentId); continue; }
      const listed = merged.get(deploymentId);
      if (!deployment) merged.delete(deploymentId);
      else if (!listed || Date.parse(listed.updateTime) < Date.parse(deployment.updateTime)) merged.set(deploymentId, deployment);
    }
    return [...merged.values()];
  }

  async create(id, config) {
    const deployment = await this.google.createDeployment(id, config);
    this.#remember(id, deployment.deploymentId, deployment);
    return deployment;
  }

  async update(id, target, config) {
    try {
      const deployment = await this.google.updateDeployment(id, target.deploymentId, config);
      this.#remember(id, target.deploymentId, deployment);
      return deployment;
    } catch (error) {
      if (error.status === 404) this.#recent.get(id)?.delete(target.deploymentId); // 別の場所で削除された
      throw error;
    }
  }

  async delete(id, deploymentId) {
    await this.google.deleteDeployment(id, deploymentId);
    this.#remember(id, deploymentId, null);
  }
}
