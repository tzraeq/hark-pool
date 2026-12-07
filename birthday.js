// Generate a random 19xx birthday whose current age is within the given range.
export function generateBirthday(minAge, maxAge) {
  if (
    !Number.isInteger(minAge) ||
    !Number.isInteger(maxAge) ||
    minAge < 0 ||
    maxAge < minAge
  ) {
    throw new RangeError("minAge and maxAge must be non-negative integers, with minAge <= maxAge");
  }

  const today = new Date();
  const currentYear = today.getFullYear();
  const currentMonth = today.getMonth() + 1;
  const currentDay = today.getDate();
  const birthdays = [];

  for (let year = 1900; year <= 1999; year++) {
    for (let month = 1; month <= 12; month++) {
      const daysInMonth = new Date(year, month, 0).getDate();
      for (let day = 1; day <= daysInMonth; day++) {
        const age =
          currentYear -
          year -
          (month > currentMonth || (month === currentMonth && day > currentDay) ? 1 : 0);
        if (age >= minAge && age <= maxAge) {
          birthdays.push(
            `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
          );
        }
      }
    }
  }

  if (birthdays.length === 0) {
    throw new RangeError(`no 19xx birthday falls between ages ${minAge} and ${maxAge}`);
  }

  return birthdays[Math.floor(Math.random() * birthdays.length)];
}
