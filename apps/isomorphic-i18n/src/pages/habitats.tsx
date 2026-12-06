import { HabitatGearMatrix, HabitatProfile } from "@/components/charts/habitat-profile";
import { HabitatNutrients } from "@/components/charts/nutrients";

export default function HabitatsPage() {
  return (
    <>
      <HabitatProfile />
      <HabitatGearMatrix />
      <HabitatNutrients />
    </>
  );
}
