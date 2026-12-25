-- 양도소득세 연도별 실현차익 기록 (사용자×연도 단위)

-- CreateTable
CREATE TABLE "capital_gains_tax_records" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "year" INTEGER NOT NULL,
    "realizedGainKrw" DECIMAL(15,2) NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "capital_gains_tax_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "capital_gains_tax_records_userId_year_key" ON "capital_gains_tax_records"("userId", "year");

-- AddForeignKey
ALTER TABLE "capital_gains_tax_records" ADD CONSTRAINT "capital_gains_tax_records_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
