export type ChannelNotActiveDetails = {
  channelId: string;
  activeChannelId: string | null;
};

export type ChannelAccessDependencies = {
  getSelectedChannelId(userId: string): Promise<string | null>;
  setSelectedChannelId(userId: string, channelId: string): Promise<void>;
  /**
   * BL-287 stage 3 (ADR 0079 §3.3, amends ADR 0004): the draft channel this user opened in the Web UI and that is still active,
   * else null (never in an agent process). Optional: a service built without it has no overlay.
   */
  getOpenDraftChannelId?(userId: string): Promise<string | null>;
};
