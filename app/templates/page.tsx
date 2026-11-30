import Link from "next/link";

import { DeleteTemplateButton } from "@/components/DeleteTemplateButton";
import { listTemplates } from "@/lib/import/templates";

export const dynamic = "force-dynamic";

/** Saved mapping templates (docs/design.md): name, fields mapped, last used, delete. */
export default async function TemplatesPage() {
  const templates = await listTemplates();

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold">Mapping templates</h1>
        <Link href="/imports" className="text-accent hover:underline">
          Back to imports
        </Link>
      </div>

      {templates.length === 0 ? (
        <p className="rounded-card border border-border bg-surface p-4 text-muted">
          No templates yet. Templates are saved from the mapping screen: enter a name under
          &ldquo;save as template&rdquo; when you map an import, and later uploads with the same
          headers are pre-filled from it.
        </p>
      ) : (
        <div className="overflow-x-auto rounded-card border border-border bg-surface">
          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="border-b border-border text-[0.8125rem] font-medium text-muted">
                <th scope="col" className="px-3 py-2">
                  Name
                </th>
                <th scope="col" className="px-3 py-2">
                  Fields mapped
                </th>
                <th scope="col" className="px-3 py-2">
                  Last used
                </th>
                <th scope="col" className="px-3 py-2">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {templates.map((template) => {
                const fields = Object.values(template.mapping);
                return (
                  <tr key={template.id} className="border-b border-border last:border-0">
                    <td className="px-3 py-2 font-mono">{template.name}</td>
                    <td className="px-3 py-2" title={fields.join(", ")}>
                      {fields.length}
                    </td>
                    <td className="px-3 py-2 text-muted">
                      {template.last_used_at === null ? (
                        "Never"
                      ) : (
                        <time dateTime={template.last_used_at}>{template.last_used_at}</time>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <DeleteTemplateButton id={template.id} name={template.name} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
