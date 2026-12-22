import { headers } from "next/headers";
import {
  buildPageStructuredData,
  resolveStaticPublicPage,
  structuredDataJson,
  type PublicPageSchema,
} from "../lib/public-structured-data";

export function StructuredDataScript({ data }: { data: unknown }) {
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replaceAll("<", "\\u003c") }}
    />
  );
}

export function PageStructuredData({ page }: { page: PublicPageSchema }) {
  return <StructuredDataScript data={buildPageStructuredData(page)} />;
}

export async function StaticPublicStructuredData() {
  const pathname = (await headers()).get("x-tecrid-pathname");
  if (!pathname) return null;
  const page = resolveStaticPublicPage(pathname);
  if (!page) return null;
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: structuredDataJson(page) }}
    />
  );
}
