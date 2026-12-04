/**
 * A ticket in No Access shows one action, Resume work, that names where it goes
 * back to. The status grid (In progress, Resolved, Cancelled, ...) is not
 * offered from there. Any other ticket keeps the grid. Rendered with the look
 * and the pickers stubbed: this is what the operator is offered, not layout.
 */
import React from "react";
import { Text } from "react-native";
import renderer, { act } from "react-test-renderer";

jest.mock("expo-image-picker", () => ({ requestCameraPermissionsAsync: jest.fn() }));
jest.mock("@/utils/safeImagePicker", () => ({
  launchCameraSafe: jest.fn(),
  launchImageLibrarySafe: jest.fn(),
}));
jest.mock("@/components/jo/Bx", () => ({ Bx: () => null }));
jest.mock("@/components/jo/ui", () => {
  const R = require("react");
  const { View: V } = require("react-native");
  const theme = new Proxy({}, { get: () => "#000" });
  const styles = new Proxy({}, { get: () => ({}) });
  return {
    Card: (p: any) => R.createElement(V, null, p.children),
    GlossFill: () => null,
    f: { d: () => ({}), t: () => ({}), m: () => ({}) },
    makeJoStyles: () => () => styles,
    useJoTheme: () => theme,
  };
});
jest.mock("@/components/tickets/TicketFormParts", () => {
  const Null = () => null;
  return {
    BoxInput: Null,
    ChoiceChips: Null,
    FieldHead: Null,
    OptionSheet: Null,
    PhotoSlot: Null,
    SelectBox: Null,
    SwitchRow: Null,
    TempBox: Null,
  };
});

import TicketDetailStatusUpdate from "@/components/TicketDetailStatusUpdate";

const noop = () => {};

function render(ticket: Record<string, unknown>, updateStatus: string) {
  const props: any = {
    ticket: { id: "t1", ticket_no: "T-1", title: "AC", site_code: "KIMS", location: "", category: "", created_at: "", ...ticket },
    updateStatus,
    setUpdateStatus: noop,
    updateRemarks: "",
    setUpdateRemarks: noop,
    updateArea: "",
    setUpdateArea: noop,
    updateCategory: "",
    setUpdateCategory: noop,
    updateBreakdownType: "",
    setUpdateBreakdownType: noop,
    areaOptions: [],
    categoryOptions: [],
    beforeTemp: "",
    setBeforeTemp: noop,
    afterTemp: "",
    setAfterTemp: noop,
    setAttachmentUri: noop,
  };
  let tree!: renderer.ReactTestRenderer;
  act(() => {
    tree = renderer.create(<TicketDetailStatusUpdate {...props} />);
  });
  return tree.root.findAllByType(Text).map((n) => [n.props.children].flat().join(""));
}

describe("status options for a ticket in No Access", () => {
  it("offers Resume work", () => {
    expect(render({ status: "No Access", resume_status: "Open" }, "Open")).toContain("Resume work");
  });

  it("names Open as where an Open ticket goes back to", () => {
    expect(render({ status: "No Access", resume_status: "Open" }, "Open").join(" ")).toContain("Back to Open");
  });

  it("names In progress as where a started ticket goes back to", () => {
    expect(render({ status: "No Access", resume_status: "Inprogress" }, "Inprogress").join(" ")).toContain(
      "Back to In progress",
    );
  });

  it("does not offer Cancelled", () => {
    expect(render({ status: "No Access", resume_status: "Open" }, "Open")).not.toContain("Cancelled");
  });

  it("does not offer a direct Resolved", () => {
    expect(render({ status: "No Access", resume_status: "Inprogress" }, "Inprogress")).not.toContain("Resolved");
  });
});

describe("status options for any other ticket", () => {
  it("keeps the status grid and has no Resume action", () => {
    const texts = render({ status: "Open" }, "Inprogress");
    expect(texts).toContain("In progress");
    expect(texts).not.toContain("Resume work");
  });

  it("still offers Cancelled on an Open ticket", () => {
    expect(render({ status: "Open" }, "Inprogress")).toContain("Cancelled");
  });
});
