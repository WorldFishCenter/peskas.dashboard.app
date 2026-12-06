import { NutrientSupply, NutrientsPerKg, SpeciesNutrients } from "@/components/charts/nutrients";

export default function NutrientsPage() {
  return (
    <>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <NutrientsPerKg />
        <NutrientSupply />
      </div>
      <SpeciesNutrients />
    </>
  );
}
