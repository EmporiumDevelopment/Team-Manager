// Groups are named by colour: Group Red, Group Yellow, ... The colour also tints the
// group's Discord role. A stage with a single group (e.g. Finals) uses the stage name.

// emoji: the colour as an emoji (e.g. on the day-pick buttons).
export const GROUP_COLOURS = [
    { name: "Red", hex: 0xE5484D, emoji: "🔴" },
    { name: "Yellow", hex: 0xF5C842, emoji: "🟡" },
    { name: "Blue", hex: 0x3B82F6, emoji: "🔵" },
    { name: "Green", hex: 0x22C55E, emoji: "🟢" },
    { name: "Purple", hex: 0xA855F7, emoji: "🟣" },
    { name: "Orange", hex: 0xF97316, emoji: "🟠" },
    { name: "Pink", hex: 0xEC4899, emoji: "🩷" },
    { name: "White", hex: 0xE8E8E8, emoji: "⚪" },
    { name: "Cyan", hex: 0x06B6D4, emoji: "🩵" },
    { name: "Lime", hex: 0x84CC16, emoji: "🍏" },
    { name: "Brown", hex: 0xA16207, emoji: "🟤" },
    { name: "Grey", hex: 0x9CA3AF, emoji: "🩶" },
    { name: "Teal", hex: 0x14B8A6, emoji: "🌊" },
    { name: "Gold", hex: 0xEAB308, emoji: "🏅" },
    { name: "Indigo", hex: 0x6366F1, emoji: "💜" },
    { name: "Black", hex: 0x3F3F46, emoji: "⚫" },
];

export function groupColour(groupNumber) {
    return GROUP_COLOURS[groupNumber - 1] ?? { name: `Group ${groupNumber}`, hex: 0x9CA3AF, emoji: "⚪" };
}

// "Red" for a multi-group stage, the stage name ("Finals") for a single group.
export function groupShortName(stage, group) {
    return stage.group_count > 1 ? groupColour(group.group_number).name : stage.name;
}

// "Group Red" / "Finals"
export function groupLabel(stage, group) {
    return stage.group_count > 1 ? `Group ${groupColour(group.group_number).name}` : stage.name;
}

// Lower-case, Discord-safe channel prefix: "red", "finals", "semi-finals".
export function groupSlug(stage, group) {
    return groupShortName(stage, group).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}
