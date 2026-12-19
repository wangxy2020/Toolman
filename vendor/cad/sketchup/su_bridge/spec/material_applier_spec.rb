# frozen_string_literal: true

require_relative "spec_helper"
require "su_bridge"
require "su_bridge/entities/material_applier"

RSpec.describe SuBridge::Entities::MaterialApplier do
  class FakeDefinition
    attr_accessor :instances, :entities

    def initialize(copies)
      @instances = Array.new(copies)
      @entities = []
    end
  end

  class FakeInstance
    attr_accessor :material, :definition
    attr_reader :entityID, :unique

    def initialize(id, copies)
      @entityID = id
      @definition = FakeDefinition.new(copies)
      @unique = false
    end

    def make_unique
      @unique = true
      @definition = FakeDefinition.new(1)
    end
  end

  let(:material) { Struct.new(:name).new("胡桃木") }

  before do
    allow(described_class).to receive(:find_or_create_material).and_return(material)
    allow(described_class).to receive(:transaction).and_yield
  end

  it "makes a shared copy unique so only the chosen entity changes" do
    chair = FakeInstance.new("11", 4)
    allow(described_class).to receive(:find_entities).and_return([chair])

    result = described_class.apply(%w[11 99], color: "#8B5A2B", nested: "replace")

    expect(chair.unique).to be(true)
    expect(chair.material).to be(material)
    expect(result).to include(applied_ids: ["11"], not_found: ["99"], made_unique: ["11"])
  end

  it "repaints the shared definition when every copy should change" do
    chair = FakeInstance.new("11", 4)
    allow(described_class).to receive(:find_entities).and_return([chair])

    result = described_class.apply(["11"], color: "#8B5A2B", all_instances: true, nested: "replace")

    expect(chair.unique).to be(false)
    expect(result[:made_unique]).to eq([])
  end

  def part(material)
    Struct.new(:material).new(material)
  end

  it "paints only the window group by default and keeps the frame's own material" do
    frame_material = Struct.new(:name).new("铝合金框")
    window = FakeInstance.new("21", 5)
    frame = part(frame_material)
    pane = part(nil)
    window.definition.entities = [frame, pane]
    allow(described_class).to receive(:find_entities).and_return([window])

    result = described_class.apply(["21"], color: "#A8C8E0", opacity: 0.3)

    expect(window.material).to be(material)
    expect(frame.material).to be(frame_material)
    expect(pane.material).to be_nil
    expect(window.unique).to be(false)
    expect(result[:nested_kept_materials]).to eq("铝合金框" => 1)
  end

  it "replaces nested materials only when asked and says what it replaced" do
    window = FakeInstance.new("21", 1)
    frame = part(Struct.new(:name).new("铝合金框"))
    window.definition.entities = [frame]
    allow(described_class).to receive(:find_entities).and_return([window])

    result = described_class.apply(["21"], color: "#A8C8E0", nested: "replace")

    expect(frame.material).to be(material)
    expect(result[:nested_replaced_materials]).to eq("铝合金框" => 1)
  end

  it "paints both sides of a face and reports a definition shared by copies" do
    definition = FakeDefinition.new(5)
    face = Sketchup::Face.new
    face.define_singleton_method(:entityID) { 31 }
    face.define_singleton_method(:parent) { definition }
    face.define_singleton_method(:material=) { |value| @material = value }
    face.define_singleton_method(:material) { @material }
    face.define_singleton_method(:back_material=) { |value| @back = value }
    face.define_singleton_method(:back_material) { @back }
    allow(described_class).to receive(:find_entities).and_return([face])

    result = described_class.apply(["31"], color: "#A8C8E0", opacity: 0.3)

    expect(face.material).to be(material)
    expect(face.back_material).to be(material)
    expect(result[:faces_in_shared_definition]).to eq("31" => 5)
  end

  it "rejects an unknown nested mode" do
    allow(described_class).to receive(:find_entities).and_return([FakeInstance.new("11", 1)])

    expect { described_class.apply(["11"], color: "#A8C8E0", nested: "all") }
      .to raise_error(SuBridge::UndoManager::ValidationError, /nested/)
  end

  it "rejects an opacity outside (0, 1]" do
    allow(described_class).to receive(:find_entities).and_return([FakeInstance.new("11", 1)])

    expect { described_class.apply(["11"], color: "#A8C8E0", opacity: 30) }
      .to raise_error(SuBridge::UndoManager::ValidationError, /opacity/)
  end

  it "fails instead of reporting success when no entity is found" do
    allow(described_class).to receive(:find_entities).and_return([])

    expect { described_class.apply(["99"], color: "#8B5A2B") }
      .to raise_error(SuBridge::UndoManager::EntityNotFoundError, /99/)
  end

  describe ".find_or_create_material" do
    before { RSpec::Mocks.space.proxy_for(described_class).reset }

    let(:materials) do
      store = {}
      Object.new.tap do |m|
        m.define_singleton_method(:[]) { |name| store[name] }
        m.define_singleton_method(:add) do |name|
          store[name] = Struct.new(:name, :color, :alpha).new(name, nil, 1.0)
        end
      end
    end

    before do
      model = Struct.new(:materials).new(materials)
      allow(Sketchup).to receive(:active_model).and_return(model)
      allow(described_class).to receive(:parse_color) { |c| c }
    end

    it "creates a see-through material from color and opacity" do
      glass = described_class.find_or_create_material("玻璃", "#A8C8E0", nil, 0.3)

      expect(glass.name).to eq("玻璃")
      expect(glass.alpha).to eq(0.3)
    end

    it "reuses an existing material unchanged" do
      first = described_class.find_or_create_material("玻璃", "#A8C8E0", nil, 0.3)

      expect(described_class.find_or_create_material("玻璃", "#000000", nil, 1.0)).to be(first)
      expect(first.alpha).to eq(0.3)
    end

    it "asks for a color instead of inventing an unnamed material" do
      expect { described_class.find_or_create_material("玻璃") }
        .to raise_error(SuBridge::UndoManager::ValidationError, /pass color/)
    end
  end
end
