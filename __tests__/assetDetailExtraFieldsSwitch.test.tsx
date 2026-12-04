/**
 * The asset mapping screen switches the open asset in place (a deep link to
 * another asset sets the selected id without leaving the detail view). Forms
 * typed into on the asset detail view must not follow: "Extra details" typed
 * for asset A would otherwise be saved to asset B, and a half typed equipment
 * name added under B.
 */
import React from "react";
import renderer, { act } from "react-test-renderer";

jest.mock("@/components/jo/Bx", () => ({ Bx: () => null }));
jest.mock("@/components/jo/ui", () => {
  const R = require("react");
  const { Pressable: P, Text: T, View: V } = require("react-native");
  const Box = (p: any) => R.createElement(V, null, p.children);
  const styles = new Proxy({}, { get: () => ({}) });
  return {
    Card: Box,
    IconButton: () => null,
    PrimaryButton: ({ label, onPress }: any) => R.createElement(P, { onPress, accessibilityLabel: label }, R.createElement(T, null, label)),
    ProgressBar: () => null,
    StatusPill: () => null,
    Chip: ({ label, onPress }: any) => R.createElement(P, { onPress, accessibilityLabel: label }, R.createElement(T, null, label)),
    f: { d: () => ({}), t: () => ({}), m: () => ({}) },
    makeJoStyles: () => () => styles,
    useJoTheme: () => new Proxy({}, { get: () => "#000" }),
  };
});
jest.mock("../components/asset-mapping/ui", () => {
  const R = require("react");
  const { Pressable: P, Text: T, View: V } = require("react-native");
  const Box = (p: any) => R.createElement(V, null, p.children);
  return {
    ActionPill: ({ label, onPress }: any) => R.createElement(P, { onPress, accessibilityLabel: label }, R.createElement(T, null, label)),
    BottomBar: Box,
    DetailTop: () => null,
    HintRow: () => null,
    InfoGrid: () => null,
    RoundAction: () => null,
    SectionCard: ({ title, children }: any) => R.createElement(V, { accessibilityLabel: title }, children),
    SpecGrid: () => null,
    Timeline: () => null,
    bottomBarSpace: () => 0,
  };
});

import AssetDetailView from "../components/asset-mapping/AssetDetailView";
import type { MappedAsset, MappingField } from "../services/AssetMappingService";

const asset = (asset_id: string): MappedAsset => ({
  asset_id,
  site_code: "JCL-KIMS",
  site_name: "KIMS",
  asset_name: `AHU ${asset_id}`,
  asset_type: "AHU",
  equipment_type: null,
  category: "Low Side",
  criticality: null,
  location: null,
  floor: null,
  qr_id: null,
  mapping_status: "pending" as MappedAsset["mapping_status"],
  nameplate_processing: false,
  nameplate_photo_url: null,
  nameplate_data: null,
  nameplate_captured_at: null,
  nameplate_captured_by_name: null,
  location_photo_url: null,
  location_captured_at: null,
  location_captured_by_name: null,
  no_access_reason: null,
  no_access_notes: null,
  no_access_proof_url: null,
  no_access_logged_at: null,
  no_access_logged_by_name: null,
  approved_at: null,
  approved_by_name: null,
  mapping_updated_at: null,
  equipment: [],
  custom_fields: {},
});

const fields: MappingField[] = [
  { id: "f1", label: "Motor make", field_type: "text", options: [], position: 1, is_active: true },
];

function view(a: MappedAsset, onSaveExtraFields = jest.fn(async () => true)) {
  return (
    <AssetDetailView
      topInset={0}
      bottomInset={0}
      asset={a}
      onBack={() => {}}
      onViewQr={() => {}}
      onNameplatePhoto={() => {}}
      onLocationPhoto={() => {}}
      onCannotAccess={() => {}}
      onEnterSpecs={() => {}}
      onPreview={() => {}}
      onEditSpecs={() => {}}
      equipment={{ onOpen: () => {}, onAdd: () => {} }}
      extraFields={fields}
      onSaveExtraFields={onSaveExtraFields}
      canApprove={false}
      approving={false}
      onApprove={() => {}}
    />
  );
}

const press = (tree: renderer.ReactTestRenderer, label: string) =>
  act(() => {
    tree.root
      .find((n) => typeof n.props.onPress === "function" && n.props.accessibilityLabel === label && typeof n.type !== "string")
      .props.onPress();
  });
const inputs = (tree: renderer.ReactTestRenderer, label: string) =>
  tree.root.findAll(
    (n) => typeof n.type !== "string" && typeof n.props.onChangeText === "function" && n.props.accessibilityLabel === label,
    { deep: false },
  );
const extraInput = (tree: renderer.ReactTestRenderer) => inputs(tree, "Motor make");

describe("asset detail switched to another asset in place", () => {
  it("closes the Extra details form typed for the previous asset", () => {
    let tree!: renderer.ReactTestRenderer;
    act(() => {
      tree = renderer.create(view(asset("AST-1")));
    });
    press(tree, "Fill details");
    act(() => extraInput(tree)[0]!.props.onChangeText("Kirloskar"));
    act(() => tree.update(view(asset("AST-2"))));
    expect(extraInput(tree)).toHaveLength(0);
  });

  it("keeps the Extra details form open while the same asset refreshes", () => {
    let tree!: renderer.ReactTestRenderer;
    act(() => {
      tree = renderer.create(view(asset("AST-1")));
    });
    press(tree, "Fill details");
    act(() => extraInput(tree)[0]!.props.onChangeText("Kirloskar"));
    act(() => tree.update(view(asset("AST-1"))));
    expect(extraInput(tree)[0]?.props.value).toBe("Kirloskar");
  });
});

describe("equipment name typed before the asset switched", () => {
  it("is not left open under the next asset", () => {
    let tree!: renderer.ReactTestRenderer;
    act(() => {
      tree = renderer.create(view(asset("AST-1")));
    });
    press(tree, "Add equipment");
    act(() => inputs(tree, "Equipment name")[0]!.props.onChangeText("Pump 1"));
    act(() => tree.update(view(asset("AST-2"))));
    expect(inputs(tree, "Equipment name")).toHaveLength(0);
  });
});
