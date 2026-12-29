import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";

// The docs that lie in the repo, where they are. Those in folders of docs/, as the decisions, aren't published.
export const collections = {
  docs: defineCollection({
    loader: glob({ base: "..", pattern: ["README.md", "docs/*.md"], generateId: ({ entry }) => entry }),
  }),
};
