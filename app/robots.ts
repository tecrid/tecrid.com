import type { MetadataRoute } from "next";

const allow = ["/", "/llms.txt"];
const disallow = ["/admin/", "/api/", "/certify/", "/confirm/", "/dashboard/", "/join/success"];

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: "*",
        allow,
        disallow,
      },
      {
        userAgent: ["OAI-SearchBot", "PerplexityBot", "Claude-SearchBot"],
        allow,
        disallow,
      },
    ],
    sitemap: "https://tecrid.com/sitemap.xml",
    host: "https://tecrid.com",
  };
}
