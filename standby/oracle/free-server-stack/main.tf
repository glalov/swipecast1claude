# CastSlate: one Oracle Always Free server (Ampere A1, 2 processors, 12 GB). Each Apply tries a
# different Phoenix area, by the hour, until one has room.
terraform {
  required_providers {
    oci = {
      source = "oracle/oci"
    }
  }
}
variable "tenancy_ocid" {}
variable "region" {}
provider "oci" { region = var.region }
data "oci_identity_availability_domains" "ads" { compartment_id = var.tenancy_ocid }
data "oci_core_vcns" "v" {
  compartment_id = var.tenancy_ocid
  display_name   = "castslate"
}
data "oci_core_subnets" "s" {
  compartment_id = var.tenancy_ocid
  vcn_id         = data.oci_core_vcns.v.virtual_networks[0].id
}
data "oci_core_images" "ubuntu" {
  compartment_id           = var.tenancy_ocid
  operating_system         = "Canonical Ubuntu"
  operating_system_version = "24.04"
  shape                    = "VM.Standard.A1.Flex"
  sort_by                  = "TIMECREATED"
  sort_order               = "DESC"
}
locals {
  public_subnets = [for x in data.oci_core_subnets.s.subnets : x.id if !x.prohibit_public_ip_on_vnic]
  ads            = data.oci_identity_availability_domains.ads.availability_domains
}
resource "oci_core_instance" "castslate" {
  compartment_id      = var.tenancy_ocid
  display_name        = "castslate-standby"
  availability_domain = local.ads[tonumber(formatdate("h", timestamp())) % length(local.ads)].name
  shape               = "VM.Standard.A1.Flex"
  shape_config {
    ocpus         = 2
    memory_in_gbs = 12
  }
  source_details {
    source_type = "image"
    source_id   = data.oci_core_images.ubuntu.images[0].id
  }
  create_vnic_details {
    subnet_id        = local.public_subnets[0]
    assign_public_ip = true
  }
  metadata = { user_data = base64encode(file("${path.module}/setup.sh")) }
  # A server that exists is never replaced by a later Apply.
  lifecycle { ignore_changes = [availability_domain, source_details, metadata] }
}
output "public_ip" { value = oci_core_instance.castslate.public_ip }
