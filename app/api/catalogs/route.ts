import { prisma } from "@/lib/db";
import { ApiError, dataResponse, errorResponse, serverErrorResponse } from "@/lib/errors";
import { isUniqueViolation } from "@/lib/import/lock";
import { logError } from "@/lib/logger";
import { readJsonObject } from "@/lib/request";

export const dynamic = "force-dynamic";

const NAME_MAX = 128;

function parseName(body: Record<string, unknown>): string {
  const raw = body.name;
  if (typeof raw !== "string") {
    throw new ApiError("validation_failed", "A catalog name is required.", {
      name: "Provide a name between 1 and 128 characters.",
    });
  }
  const name = raw.trim();
  if (name.length < 1 || name.length > NAME_MAX) {
    throw new ApiError("validation_failed", "A catalog name is required.", {
      name: "Provide a name between 1 and 128 characters.",
    });
  }
  if (/[\0/\\]/.test(name)) {
    throw new ApiError("validation_failed", "That catalog name contains invalid characters.", {
      name: "Slashes and null bytes are not allowed.",
    });
  }
  return name;
}

export async function GET() {
  try {
    const catalogs = await prisma.catalog.findMany({
      orderBy: { id: "asc" },
      include: { _count: { select: { products: true } } },
    });
    return dataResponse(
      catalogs.map((catalog) => ({
        id: catalog.id,
        name: catalog.name,
        product_count: catalog._count.products,
      })),
    );
  } catch (error) {
    logError("api.failed", error, { route: "GET /api/catalogs" });
    return serverErrorResponse();
  }
}

export async function POST(request: Request) {
  try {
    const name = parseName(await readJsonObject(request, ["name"]));

    const taken = () =>
      new ApiError("validation_failed", "A catalog with that name already exists.", {
        name: "This name is taken.",
      });
    if (await prisma.catalog.findUnique({ where: { name } })) throw taken();

    // Two creates of the same name can both pass the check above; the unique key decides.
    const catalog = await prisma.catalog.create({ data: { name } }).catch((error: unknown) => {
      throw isUniqueViolation(error) ? taken() : error;
    });
    return dataResponse({ id: catalog.id, name: catalog.name, product_count: 0 }, { status: 201 });
  } catch (error) {
    if (error instanceof ApiError) return errorResponse(error);
    logError("api.failed", error, { route: "POST /api/catalogs" });
    return serverErrorResponse();
  }
}
