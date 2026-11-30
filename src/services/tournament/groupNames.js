// Groups are named by colour: Group Red, Group Yellow, ... The colour also tints the
// group's Discord role. A stage with a single group (e.g. Finals) uses the stage name.

export const GROUP_COLOURS = [
    { name: "Red", hex: 0xE5484D },
    { name: "Yellow", hex: 0xF5C842 },
    { name: "Blue", hex: 0x3B82F6 },
    { name: "Green", hex: 0x22C55E },
    { name: "Purple", hex: 0xA855F7 },
    { name: "Orange", hex: 0xF97316 },
    { name: "Pink", hex: 0xEC4899 },
    { name: "White", hex: 0xE8E8E8 },
    { name: "Cyan", hex: 0x06B6D4 },
    { name: "Lime", hex: 0x84CC16 },
    { name: "Brown", hex: 0xA16207 },
    { name: "Grey", hex: 0x9CA3AF },
    { name: "Teal", hex: 0x14B8A6 },
    { name: "Gold", hex: 0xEAB308 },
    { name: "Indigo", hex: 0x6366F1 },
    { name: "Black", hex: 0x3F3F46 },
];

export function groupColour(groupNumber) {
    return GROUP_COLOURS[groupNumber - 1] ?? { name: `Group ${groupNumber}`, hex: 0x9CA3AF };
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
